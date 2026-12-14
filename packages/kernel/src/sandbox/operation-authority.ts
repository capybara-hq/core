import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import {
  type OperationRules,
  type PermissionProfile,
  parseOperationRules,
  parseSandboxBrowseScope,
  parseSandboxOperationScope,
  type SandboxActor,
  type SandboxBoundary,
  type SandboxBrowseScope,
  type SandboxOperationScope,
  SandboxScopeDeniedError,
  type SignedApproval,
  signedApprovalRefusalMessage,
  validatePrivateHost,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { hasUnattendedTaskRun, unattendedTaskRunOf } from "../automations/unattended.js";
import {
  ACTOR_DEVICE_ACCESS_REASON,
  ACTOR_NOT_DEVICE_OWNER_REASON,
  type PermissionContextV2,
  PermissionContextV2Schema,
  permissionCodePointCompare,
} from "../conversations/events.js";
import {
  PermissionProfileStore,
  type PermissionRoot,
} from "../conversations/permission-profile-store.js";
import { canonicalRoot } from "../devices/working-root.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import {
  TransactionHost,
  withTransactionFencePrelude,
} from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { coversExpansion, liveDelegation } from "../signing/live-delegation.js";
import type { DeviceSandbox } from "./device-sandbox.js";
import { hostGrantable } from "./device-sandbox.js";
import { DEFAULT_ALLOWED_PROFILES } from "./device-sandbox-settings.js";
import {
  type KernelReadMethod,
  type KernelReadRoute,
  type KernelReadTarget,
  KernelReadUnsupported,
  kernelReadCovering,
  kernelReadRoute,
} from "./kernel-read.js";
import { coversHost } from "./modes.js";
import { NetworkGrants } from "./network-grants.js";
import {
  EscalationGrantMissingError,
  type ExecutionGrants,
  isExecutionMethod,
  parseStartingExecutionGrants,
} from "./operation-authority-types.js";
import { currentCrossingApproval, OperationRulesService } from "./operation-rules.js";
import {
  authorityVectorFor,
  PermissionAuthorityEpochStore,
} from "./permission-authority-epochs.js";
import { assertAuthorityHeld, PermissionAuthorityLock } from "./permission-authority-lock.js";
import {
  PermissionAdmissionUnavailable,
  type PermissionAvailability,
  type PermissionAvailabilityCause,
  runtimeReportVerdict,
} from "./permission-availability.js";
import { PermissionCallGrants } from "./permission-call-grants.js";
import type { PermissionCallRef, PermissionReviewSnapshot } from "./permission-call-types.js";
import { PermissionConfigPublication } from "./permission-config-publication.js";
import type { AppliedEnvironment, AppliedOuterNetwork } from "./permission-context-types.js";
import {
  type PermissionContextSubject,
  PermissionContextSubjectChanged,
} from "./permission-context-types.js";
import { hostsWithinOuter, PermissionFacts, permissionScopeHash } from "./permission-facts.js";
import {
  ESCALATION_UNATTENDED_WHY,
  escalationCeilingWhy,
  escalationRuntimeWhy,
  normalizePermissionExpansion,
  runtimeWriteRootRefusal,
  withinDirectory,
} from "./review/permission-candidate.js";
import { ruleCapRefusal } from "./rule-caps.js";
import type { SandboxUseContext } from "./use-context.js";
export type SandboxAuthorityOperation =
  | "exec"
  | "readFile"
  | "writeFile"
  | "stat"
  | "list"
  | "scan"
  | "backgroundStart";
export interface PermissionScopeFacts {
  operationId: string;
  admitBeforeMs: number;
  deviceId: string;
  rootConversationId: string;
  profileRevision: number;
  ceilingRevision: string;
  profile: PermissionProfile;
  actor: SandboxActor;
  tag: string;
  workingRoot: string;
  /** The bound project's path when it is the working root, else null (free mode). */
  projectRoot: string | null;
  writeRoots: readonly string[];
  allowedHosts: readonly string[];
  /** The sandbox network of the call ({@link sandboxNetworkOf}); `allowlist` uses `allowedHosts`. */
  network: "open-public" | "allowlist" | "none";
  /** The provider's boundary: an `instance` device's scope is its whole filesystem. */
  boundary: SandboxBoundary;
  outsideSandboxCeiling: boolean;
  /**
   * A device with an owner (`deviceHasOwner`): the scope carries operation `rules` ({@link
   * OperationRules}) instead of a filesystem and network, its write roots `writeRoots`, its
   * private hosts {@link privateHosts}, its internet open.
   */
  owner?: boolean;
  /** An owner device's private hosts (remembered, the run's grants, this call's grants). */
  privateHosts?: readonly string[];
  approvals?: SignedApproval[];
  /**
   * An approved per-call sandbox escalation of this exact call (its immutable call grant): the
   * operation runs outside the sandbox, within the device's outside-sandbox ceiling, under any
   * profile. Only admission sets it, from the grant row; never a caller.
   */
  escalated?: boolean;
}
const UNPROVED_ENVIRONMENT =
  "The device's installed environment is not verified yet; it is checked when the device starts";
/**
 * A device state for which the recorded context carries no scope and admission refuses. An
 * `unsupported` state carries its cause, from which admission renders the model's text (R9); the
 * recorded context keeps only the state and the reason.
 */
type WithheldScope =
  | { state: "unsupported"; reason: string; cause: PermissionAvailabilityCause }
  | { state: "unprobed"; reason: string };
const RUNTIME_CAUSE: PermissionAvailabilityCause = { kind: "runtime" };
/**
 * The one verdict over a device's runtime report and its applied environment (B1, B-16): the
 * recorded permission context withholds its scope exactly when this returns a verdict, and
 * admission refuses with the same reason, so the model is never told it can do what admission
 * refuses, nor the reverse (the same for every provider, B-15; device-provider spec §6.7).
 * Unknown applied facts precede a positive capability report (the applied environment is proved
 * by that same current report, its boundary included); a working root that is not the installed
 * workspace (no project) is never installed scope. The sandbox is the same under every profile
 * (support v2): a runtime that enforces per-operation scopes, or an instance-boundary provider
 * whose instance is the sandbox.
 */
function withheldScope(input: {
  availability: PermissionAvailability;
  workingRoot: string;
  projectPath: string | null;
  applied: AppliedEnvironment | null;
}): WithheldScope | null {
  const { availability, applied } = input;
  if (availability.state === "unprobed") return { state: "unprobed", reason: availability.reason };
  if (availability.state === "unsupported")
    return {
      state: "unsupported",
      reason: availability.reason,
      cause: availability.cause ?? RUNTIME_CAUSE,
    };
  if (
    applied === null ||
    (input.projectPath === null && input.workingRoot !== applied.roots.workspace)
  )
    return { state: "unprobed", reason: UNPROVED_ENVIRONMENT };
  if ("declarations" in availability) return null;
  const verdict = runtimeReportVerdict(availability.report);
  return verdict === null ? null : { state: "unsupported", reason: verdict, cause: RUNTIME_CAUSE };
}
/**
 * The profile every kernel read is sent with: a restricted one, so the runtime enforces its single
 * read root (a symlink out of the project is refused) whatever the conversation selected.
 */
const KERNEL_READ_PROFILE: PermissionProfile = "request-approval";
/**
 * The sandbox network of a call: the device sandbox's mode within an instance's applied outer
 * boundary (an open network never sits inside an allowlisted or disabled one); `allowlist` takes
 * the call's hosts, and an allowlist without hosts is `none` at the scope.
 */
export function sandboxNetworkOf(
  box: Pick<DeviceSandbox, "networkMode">,
  outer: AppliedOuterNetwork | null | undefined,
): "open-public" | "allowlist" | "none" {
  if (box.networkMode === "none" || outer?.kind === "none") return "none";
  if (box.networkMode === "open" && outer?.kind !== "allowlist") return "open-public";
  return "allowlist";
}
/** Why a device with an owner works nowhere: its working root is one the machine refuses. */
const OWNER_ROOT_REFUSED =
  "The conversation's project directory is one this computer never lets the agent write (a system, secret or protected directory); choose another project";
/** The write roots of owner rules as a list (an owner device's rules never name `instance`). */
const writableOf = (rules: OperationRules): string[] =>
  rules.writeRoots === "instance" ? [] : [...rules.writeRoots];
/** An absolute, normalized posix path without a trailing `/` (except `/` itself). */
const plainAbsolute = (p: string): boolean =>
  posix.isAbsolute(p) && posix.normalize(p) === p && (p === "/" || !p.endsWith("/"));
/** An instance-boundary device's scope: its whole filesystem, plus the working root it names. */
const instanceRoots = (workingRoot: string): string[] =>
  [...new Set(["/", workingRoot])].sort(permissionCodePointCompare);
/**
 * Only server-resolved facts enter this constructor; callers never submit roots or profile. It
 * never branches on the profile: every call is sandboxed (scoped filesystem, the sandbox network),
 * and only an escalated call within the outside-sandbox ceiling gets the device pair. A scoped
 * filesystem names the project root and the write roots only: what a sandboxed operation may read
 * is the provider's rule.
 */
export function intersectPermissionScope(f: PermissionScopeFacts): SandboxOperationScope {
  if (f.escalated && (!f.outsideSandboxCeiling || f.boundary === "instance"))
    throw new ApiError(
      "forbidden",
      "Running outside the sandbox requires the device's current outside-sandbox ceiling",
    );
  const escalated = f.escalated === true;
  const hosts = [...new Set(f.allowedHosts)].sort();
  const base = {
    operationId: f.operationId,
    admitBeforeMs: f.admitBeforeMs,
    deviceId: f.deviceId,
    rootConversationId: f.rootConversationId,
    profileRevision: f.profileRevision,
    ceilingRevision: f.ceilingRevision,
    profile: f.profile,
    actor: f.actor,
    tag: f.tag,
  };
  // a device with an owner: its rules (device model simplification design, §6.2), the same
  // write roots and private hosts for every method; outside the sandbox for this one call only
  if (f.owner === true) {
    // a per-call grant past what one operation's rules carry: refused with what to do, never a
    // rules parse failure
    const full = ruleCapRefusal({ writeRoots: f.writeRoots, privateHosts: f.privateHosts ?? [] });
    if (full !== null) throw new ApiError("forbidden", full);
    const rules: OperationRules = {
      writeRoots: [...new Set(f.writeRoots)].sort(permissionCodePointCompare),
      privateHosts: [...new Set(f.privateHosts ?? [])].sort(permissionCodePointCompare),
      publicNetwork: "open",
      ...(escalated && { outsideSandbox: true as const }),
    };
    return { ...base, rules: parseOperationRules(rules) };
  }
  return parseSandboxOperationScope({
    ...base,
    filesystem: escalated
      ? { kind: "device" }
      : f.boundary === "instance"
        ? {
            kind: "scoped",
            projectRoot: f.projectRoot,
            writeRoots: instanceRoots(f.workingRoot),
          }
        : {
            kind: "scoped",
            projectRoot: f.projectRoot,
            writeRoots: [...new Set(f.writeRoots)].sort(),
          },
    network: escalated
      ? { kind: "environment" }
      : f.network === "open-public"
        ? { kind: "open-public" }
        : f.network === "allowlist" && hosts.length
          ? { kind: "allowlist", hosts }
          : { kind: "none" },
  });
}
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
    ctx: { orgId: string; deviceId: string; accountId: string },
    signal: AbortSignal,
    narrow?: { readRoots: readonly string[] },
  ): Promise<SandboxBrowseScope> {
    return (await this.resolveBrowseAdmission(ctx, signal, narrow)).scope;
  }
  /** {@link resolveBrowse}, with whether the device has an owner (what its intent binds). */
  @Transactional()
  async resolveBrowseAdmission(
    ctx: { orgId: string; deviceId: string; accountId: string },
    signal: AbortSignal,
    narrow?: { readRoots: readonly string[] },
  ): Promise<{ scope: SandboxBrowseScope; owner: boolean }> {
    signal.throwIfAborted();
    await this.locks.acquire({ orgId: ctx.orgId, deviceId: ctx.deviceId }, { kind: "admit" });
    await this.publication.assertCurrent();
    if (!(await this.isActiveMember(ctx.orgId, ctx.accountId)))
      throw new ApiError("device.not_found", "Device not found");
    await this.facts.preview(ctx.orgId, ctx.accountId, ctx.deviceId);
    const scope = await this.facts.projectScope(ctx.orgId, ctx.accountId, ctx.deviceId);
    if (!scope.supported)
      throw new ApiError(
        "device.projects_unsupported",
        "Current owner and organization ceilings do not permit browsing",
      );
    // the base the picker starts from: the provider's reported home, else the workspace
    const readRoots =
      narrow === undefined ? [scope.home ?? scope.workspace] : [...new Set(narrow.readRoots)];
    if (readRoots.length === 0 || readRoots.some((root) => !plainAbsolute(root)))
      throw new ApiError("forbidden", "Browse roots are absolute, normalized paths");
    const operationId = randomUUID();
    const vector = authorityVectorFor(
      await this.epochs.readLocked({ orgId: ctx.orgId, deviceId: ctx.deviceId }),
      scope.owner === true,
    );
    const browse = parseSandboxBrowseScope({
      operationId,
      deviceId: ctx.deviceId,
      accountId: ctx.accountId,
      admitBeforeMs: Date.now() + 30000,
      ceilingRevision: permissionScopeHash(vector),
      readRoots,
      tag: operationId,
    });
    return { scope: browse, owner: scope.owner === true };
  }
  /**
   * The one actor liveness predicate of owner browsing, the recorded permission context and the
   * managed device context writer: an active account that is still a member of a live org.
   */
  async isActiveMember(orgId: string, accountId: string): Promise<boolean> {
    const member = await this.db
      .selectFrom("memberships as m")
      .innerJoin("accounts as a", "a.id", "m.account_id")
      .innerJoin("orgs as o", "o.id", "m.org_id")
      .select("m.account_id")
      .where("m.org_id", "=", orgId)
      .where("m.account_id", "=", accountId)
      .where("a.status", "=", "active")
      .where("o.deleted_at", "is", null)
      .executeTakeFirst();
    return member !== undefined;
  }
  async subjectFor(ctx: SandboxUseContext) {
    const root = await this.profiles.readOwnedRoot(
      ctx.orgId,
      ctx.holderConversationId,
      ctx.actor.accountId,
    );
    return { orgId: ctx.orgId, deviceId: ctx.deviceId, rootConversationId: root.id };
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
    const snapshot = await this.snapshot(
      ctx,
      call,
      signal,
      undefined,
      crossing === undefined ? {} : { crossing },
    );
    // org-filter: snapshot verified ctx.holderConversationId in ctx.orgId above
    const messages = await this.db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", ctx.holderConversationId)
      .where("run_id", "=", call.runId)
      .where("type", "=", "assistant_message")
      .execute();
    if (
      !messages.some(
        (row) =>
          Array.isArray((row.payload as { content?: unknown }).content) &&
          (row.payload as { content: unknown[] }).content.some(
            (v: unknown) =>
              v !== null &&
              typeof v === "object" &&
              "type" in v &&
              v.type === "tool_call" &&
              "id" in v &&
              v.id === call.callId,
          ),
      )
    )
      throw new ApiError("forbidden", "The permission review has no recorded tool call");
    return snapshot;
  }
  @Transactional()
  async resolve(
    ctx: SandboxUseContext,
    operation: SandboxAuthorityOperation,
    signal: AbortSignal,
  ): Promise<SandboxOperationScope> {
    const f = await this.snapshot(
      ctx,
      { runId: ctx.actor.runId ?? "", callId: "" },
      signal,
      undefined,
      { admission: true },
    );
    return this.scopeOf(ctx, operation, f);
  }
  @Transactional()
  async resolveInvocation(
    ctx: SandboxUseContext,
    operation: SandboxAuthorityOperation,
    call: PermissionCallRef,
    signal: AbortSignal,
  ) {
    let networkGrant: ExecutionGrants | undefined;
    const f = await this.snapshot(
      ctx,
      call,
      signal,
      (grant) => {
        networkGrant = grant;
      },
      { admission: true },
    );
    // org-filter: snapshot verified ctx.holderConversationId in ctx.orgId above
    const started = await this.db
      .selectFrom("conversation_events")
      .select("payload")
      .where("conversation_id", "=", ctx.holderConversationId)
      .where("run_id", "=", call.runId)
      .where("type", "=", "tool_call_started")
      .where(sql<string>`payload->>'callId'`, "=", call.callId)
      .executeTakeFirst();
    if (!started) throw new ApiError("forbidden", "The operation has no canonical started call");
    const payload = started.payload as {
      toolKey?: string;
      specHash?: string;
      permissionInput?: {
        callInputHash: string;
        resolvedInputHash: string;
        outsideSubject?: string;
        sandbox?: "escalated";
      };
    };
    const permissionInput: {
      callInputHash: string | undefined;
      resolvedInputHash: string | undefined;
    } = {
      callInputHash: payload.permissionInput?.callInputHash,
      resolvedInputHash: payload.permissionInput?.resolvedInputHash,
    };
    const requested = payload.permissionInput?.sandbox;
    const {
      orgId,
      rootConversationId,
      conversationId,
      deviceId,
      accountId,
      runId,
      callId,
      profile,
      profileRevision,
      scopeRevision,
      authorityRevision,
    } = f;
    const grant =
      payload.toolKey &&
      payload.specHash &&
      permissionInput.callInputHash !== undefined &&
      permissionInput.resolvedInputHash !== undefined
        ? await this.callGrants.findForAdmission({
            orgId,
            rootConversationId,
            conversationId,
            deviceId,
            accountId,
            runId,
            callId,
            profile,
            profileRevision,
            scopeRevision,
            authorityRevision,
            toolKey: payload.toolKey,
            specHash: payload.specHash,
            callInputHash: permissionInput.callInputHash,
            resolvedInputHash: permissionInput.resolvedInputHash,
          })
        : null;
    // outside the sandbox for this exact call's command only (a native method of the same call
    // keeps the base scope), under any profile: Full access auto-grants it, never skips the grant
    const escalated = grant?.scopeKind === "sandbox-escalation" && isExecutionMethod(operation);
    // a call that asked to run outside the sandbox runs escalated or not at all: a missed grant
    // (the device, ceiling or scope changed since the approval) or a ceiling that no longer allows
    // it is a pre-effect refusal, never a sandboxed run
    if (
      requested === "escalated" &&
      isExecutionMethod(operation) &&
      (!escalated || f.escalationRefusal)
    )
      throw new EscalationGrantMissingError(
        f.escalationRefusal
          ? `Sandbox escalation is unavailable: ${f.escalationRefusal}`
          : "The call's sandbox escalation grant no longer matches",
      );
    if (!escalated && grant && grant.scopeKind !== "sandbox-escalation") {
      normalizePermissionExpansion(grant.expansion, f);
      // never a system runtime or socket directory as a write root, whatever approved it
      const runtime = grant.expansion.writeDirectories
        .map((root) => runtimeWriteRootRefusal(root))
        .find((refusal) => refusal !== null);
      if (runtime) throw new ApiError("forbidden", runtime);
      if (
        grant.expansion.hosts.some((host) =>
          f.hostCeiling
            ? !hostGrantable(f.hostCeiling, host)
            : f.policy.network.kind !== "open-public" &&
              !f.policy.network.hosts.some((pattern) => coversHost(pattern, host)),
        )
      )
        throw new ApiError("forbidden", "Permission expansion exceeds the current ceiling");
    }
    // an accepted host addition the applied instance outer boundary does not cover cannot be
    // reached: cut like the base hosts, so admission never names more than the context (B-15);
    // an open sandbox network needs none, and an instance-boundary device takes none per call
    const expansionHosts =
      f.network === "allowlist" && f.boundary !== "instance"
        ? hostsWithinOuter(grant?.expansion.hosts ?? [], f.outerNetwork ?? undefined)
        : [];
    // a device with an owner: an accepted host addition that is a single private host joins the
    // call's private hosts (its internet is open, so a public one needs none)
    const privateAdditions = f.owner
      ? (grant?.expansion.hosts ?? []).filter((host) => validatePrivateHost(host).length === 0)
      : [];
    const delegated =
      f.owner &&
      grant &&
      grant.source !== "human" &&
      (escalated || grant.scopeKind === "directories-and-hosts") &&
      coversExpansion(f.delegation, escalated, grant.expansion)
        ? f.delegation
        : undefined;
    if (f.owner && !delegated && !escalated && grant?.scopeKind === "directories-and-hosts") {
      const directory = grant.expansion.writeDirectories.some(
        (root) => !f.baseWriteDirectories.includes(root),
      );
      if (directory || privateAdditions.length)
        throw new SandboxScopeDeniedError(
          signedApprovalRefusalMessage(
            { reason: "missing", kind: directory ? "directory" : "private-host" },
            "The prior call grant needs a signed directory or private host approval.",
          ),
        );
    }
    let approvals = f.signedApprovals ?? [];
    if (delegated) {
      if (!approvals.some((a) => a.statement.nonce === delegated.statement.nonce))
        approvals = [...approvals, delegated];
      await this.rules.withApprovals(
        deviceId,
        {
          writeRoots: [...f.baseWriteDirectories, ...(grant?.expansion.writeDirectories ?? [])],
          privateHosts: [...(f.privateHosts ?? []), ...privateAdditions],
          publicNetwork: "open",
          ...(escalated && { outsideSandbox: true }),
        },
        approvals,
      );
    } else if (f.owner && escalated) {
      const row =
        grant.approvalId === undefined
          ? undefined
          : await this.db
              .selectFrom("approvals")
              .select("signature")
              .where("org_id", "=", orgId)
              .where("id", "=", grant.approvalId)
              .where("status", "=", "approved")
              .executeTakeFirst();
      const epoch = await this.rules.keysEpoch(orgId, deviceId);
      const approval = currentCrossingApproval(row?.signature, epoch, "outside-sandbox");
      if (!approval)
        throw new SandboxScopeDeniedError(
          signedApprovalRefusalMessage(
            { reason: row?.signature ? "expired" : "missing", kind: "outside-sandbox" },
            "The call needs a current outside-sandbox signature.",
          ),
        );
      const signedRules = await this.rules.withApprovals(
        deviceId,
        {
          writeRoots: [...f.baseWriteDirectories],
          privateHosts: [...(f.privateHosts ?? [])],
          publicNetwork: "open",
          outsideSandbox: true,
        },
        [...approvals, approval],
      );
      approvals = signedRules.approvals ?? [];
    }
    const scope = this.scopeOf(
      ctx,
      operation,
      {
        ...f,
        baseWriteDirectories: [
          ...f.baseWriteDirectories,
          ...(grant?.expansion.writeDirectories ?? []),
        ],
        baseHosts: [...f.baseHosts, ...expansionHosts],
        privateHosts: [...(f.privateHosts ?? []), ...privateAdditions],
        signedApprovals: approvals,
      },
      escalated,
    );
    const hosts = isExecutionMethod(operation)
      ? [...new Set([...(networkGrant?.hosts ?? []), ...expansionHosts])].sort()
      : [];
    const executionGrants = isExecutionMethod(operation)
      ? parseStartingExecutionGrants({
          version: 1,
          grants: hosts.length
            ? {
                hosts,
                // The accepted per-call addition takes source precedence over the run/task envelope.
                source: expansionHosts.length
                  ? { kind: "run", id: call.runId, accountId: ctx.actor.accountId }
                  : networkGrant?.source,
              }
            : null,
        })
      : null;
    // an escalation grant is provenance of its command only, never of a native method's base scope
    const permissionGrantId =
      grant && (grant.scopeKind !== "sandbox-escalation" || escalated) ? grant.id : null;
    return {
      scope,
      permissionGrantId,
      ...(escalated &&
        delegated && { delegatedOutsideSubject: payload.permissionInput?.outsideSubject }),
      grantedHosts: hosts,
      executionGrants,
      ...(f.projectWriteAuthority && { projectWriteAuthority: f.projectWriteAuthority }),
    };
  }

  /**
   * The scope of one kernel read (permission activation L2): the conversation's profile scope from
   * the same authority snapshot admission reads, intersected with the one path the read may reach
   * ({@link kernelReadCovering}). By purpose:
   * - `project_root` (Hook 1): the bound project as the working root it becomes once read (the
   *   review's fallbacks apply: a root outside the mode or above the home is refused); the root's
   *   `stat`, `AGENTS.md`, `.agents/skills/**`.
   * - `write_base` (streaming tool input spec §4.1): the working root admission decides for a tool
   *   call; `stat` and `readFile` of exactly the one path, which must lie strictly inside that
   *   working root, never the root itself (a path a `Write` reaches only by escalation gets no
   *   base).
   * - `git_root` (a device with an owner only, whose reads are machine-wide): `stat` of
   *   `<ancestor>/.git` of its directory, which may lie outside the working root.
   * The restricted {@link KERNEL_READ_PROFILE} whenever the runtime enforces it (the runtime then
   * enforces the read root, symlinks included); the conversation's admitted Full access only on an
   * isolated Full-only runtime; a host machine without restricted enforcement throws
   * {@link KernelReadUnsupported} ({@link kernelReadRoute}). No write roots, no hosts, never a
   * per-call grant. Called under the run's claim only (the intents check its run state).
   */
  @Transactional()
  async resolveKernelRead(
    ctx: SandboxUseContext,
    read: KernelReadTarget,
    method: KernelReadMethod,
    path: string,
    signal: AbortSignal,
  ): Promise<SandboxOperationScope> {
    if (
      read.purpose !== "project_root" &&
      read.purpose !== "write_base" &&
      read.purpose !== "git_root"
    )
      throw new ApiError("forbidden", "Unknown kernel read purpose");
    const covering = kernelReadCovering(read, method, path);
    if (covering === null)
      throw new ApiError(
        "forbidden",
        read.purpose === "project_root"
          ? "A kernel read reaches only the project's root, its AGENTS.md and its .agents/skills"
          : read.purpose === "git_root"
            ? "A git root read reaches only <directory>/.git of its directory and ancestors, by stat"
            : "A write base read reaches only its one file, by stat or readFile",
      );
    const f = await this.snapshot(
      ctx,
      { runId: ctx.actor.runId ?? "", callId: "" },
      signal,
      undefined,
      read.purpose === "project_root" ? { projectUsable: true } : {},
    );
    if (read.purpose === "project_root") {
      const bound = await this.profiles.readOwnedRoot(
        ctx.orgId,
        ctx.holderConversationId,
        ctx.actor.accountId,
      );
      if (
        bound.project_path === null ||
        canonicalRoot(bound.project_path) !== canonicalRoot(read.root) ||
        canonicalRoot(f.workingRoot) !== canonicalRoot(read.root)
      )
        throw new ApiError(
          "forbidden",
          "The kernel read's root is not the conversation's usable project root",
        );
    } else if (read.purpose === "git_root") {
      // a device with an owner reads the whole machine (its deny list aside, the machine's rule):
      // only there is a directory outside the working root looked up
      if (!f.owner)
        throw new ApiError("forbidden", "A git root read is for a device with an owner only");
    } else if (
      // exactly one file inside the working root, never the root directory itself
      canonicalRoot(covering) === canonicalRoot(f.workingRoot) ||
      !withinDirectory(covering, f.workingRoot)
    )
      throw new ApiError(
        "forbidden",
        "The write base read is outside the conversation's working root",
      );
    // the recorded runtime support decides the route: restricted when enforced, Full access only
    // on an isolated Full-only runtime, nothing on a host machine without restricted enforcement
    const availability = f.availability as PermissionAvailability;
    // a runtime that cannot enforce its sandbox (one that only runs outside it) gets no read
    if (availability.state === "unsupported") throw new KernelReadUnsupported();
    let route: KernelReadRoute = "restricted";
    if (availability.state === "supported" && "report" in availability) {
      route = kernelReadRoute({
        restricted:
          availability.report.restricted !== null ||
          (availability.report.boundary === "instance" && !availability.report.unavailableReason),
        fullAccess: availability.report.outsideSandbox,
        // an instance-boundary runtime is isolated from its host's files
        isolated: availability.report.boundary === "instance",
      });
      if (route === "refused") throw new KernelReadUnsupported();
    }
    const { signedApprovals: _approvals, ...readFacts } = f;
    const profile = this.scopeOf(ctx, method, readFacts);
    if (
      read.purpose !== "git_root" &&
      (profile.rules !== undefined || profile.filesystem.kind === "scoped") &&
      !withinDirectory(covering, f.workingRoot)
    )
      throw new ApiError("forbidden", "The kernel read is outside the conversation's profile");
    // a device with an owner: read-only rules (no write root, no private host); the covering-path
    // check above confines the read's path, and a native read reaches no network
    if (profile.rules !== undefined)
      return parseSandboxOperationScope({
        ...profile,
        profile: route === "full" ? profile.profile : KERNEL_READ_PROFILE,
        rules: { writeRoots: [], privateHosts: [], publicNetwork: "open" },
      });
    // a restricted read-only scope whenever the runtime enforces it, whatever the conversation's
    // profile: a runtime keyed on Full access may follow a symlinked AGENTS.md or SKILL.md out of
    // the project, and a kernel read has no tool call or review to show for it. An instance
    // boundary runs only its instance scope (the instance is the sandbox, a narrower scope is
    // refused by the provider); the covering-path check above confines the read's path
    const instance =
      availability.state === "supported" &&
      ("declarations" in availability
        ? !availability.declarations.owner
        : availability.report.boundary === "instance" && !availability.report.unavailableReason);
    return parseSandboxOperationScope({
      ...profile,
      profile: route === "full" ? profile.profile : KERNEL_READ_PROFILE,
      filesystem: instance
        ? {
            kind: "scoped",
            projectRoot: covering,
            writeRoots: instanceRoots(f.workingRoot),
          }
        : { kind: "scoped", projectRoot: covering, writeRoots: [] },
      network: { kind: "none" },
    });
  }

  private scopeOf(
    ctx: SandboxUseContext,
    operation: SandboxAuthorityOperation,
    f: PermissionReviewSnapshot,
    escalated = false,
  ): SandboxOperationScope {
    if (
      !["exec", "readFile", "writeFile", "stat", "list", "scan", "backgroundStart"].includes(
        operation,
      )
    )
      throw new ApiError("forbidden", "Unknown sandbox operation");
    // the recorded context withholds its scope for exactly these states (B-16)
    if (f.admissionRefusal) {
      // a device that cannot run scoped work is the typed pre-effect refusal: the model gets the
      // kernel's text for its cause, never the generic "may not have completed" one
      if (f.availability.state === "unsupported")
        throw new PermissionAdmissionUnavailable(
          f.availability.cause ?? RUNTIME_CAUSE,
          f.admissionRefusal,
        );
      throw new ApiError("forbidden", f.admissionRefusal);
    }
    const operationId = randomUUID();
    return intersectPermissionScope({
      operationId,
      admitBeforeMs: Date.now() + 30000,
      deviceId: ctx.deviceId,
      rootConversationId: f.rootConversationId,
      profileRevision: f.profileRevision,
      ceilingRevision: f.authorityRevision,
      profile: f.profile,
      actor: ctx.actor,
      tag: operationId,
      workingRoot: f.workingRoot,
      projectRoot: f.projectRoot,
      writeRoots: f.baseWriteDirectories,
      allowedHosts: isExecutionMethod(operation) ? f.baseHosts : [],
      // a native method reaches no network: only executions carry the sandbox network
      network: isExecutionMethod(operation) ? (f.network ?? "none") : "none",
      boundary: f.boundary ?? "operation",
      outsideSandboxCeiling: f.outsideSandboxCeiling,
      ...(f.owner === true && { owner: true, privateHosts: f.privateHosts ?? [] }),
      ...(f.signedApprovals && { approvals: f.signedApprovals }),
      ...(escalated ? { escalated: true } : {}),
    });
  }
  @Transactional({ propagation: "mandatory" })
  private async snapshot(
    ctx: SandboxUseContext,
    call: PermissionCallRef,
    signal: AbortSignal,
    captureGrant?: (grant: ExecutionGrants | undefined) => void,
    opts: { projectUsable?: true; crossing?: "site-access" | "widening"; admission?: true } = {},
  ): Promise<PermissionReviewSnapshot> {
    signal.throwIfAborted();
    if (ctx.actor.runId && call.runId !== ctx.actor.runId)
      throw new ApiError("forbidden", "Permission call does not match its run");
    if (ctx.actor.conversationId !== ctx.holderConversationId)
      throw new ApiError("forbidden", "Operation actor does not match its conversation");
    const initial = await this.profiles.readOwnedRoot(
      ctx.orgId,
      ctx.holderConversationId,
      ctx.actor.accountId,
    );
    await this.facts.view(ctx.orgId, ctx.actor.accountId, initial);
    const subject = {
      orgId: ctx.orgId,
      deviceId: ctx.deviceId,
      rootConversationId: initial.id,
    };
    await this.locks.acquire(subject, { kind: "admit" });
    // the recorded context's actor predicate: a disabled or removed actor is refused alike (B-19).
    // Both readers refuse in the same two steps with the same errors: the unlocked owned-root read
    // (`conversation.not_found`), then this backstop under the locks for an actor removed in
    // between (`forbidden`, the text `readContextLocked` and the managed writer throw). The
    // recorder maps both codes to its one `actor` run error: the model-facing refusal is the same
    if (!(await this.isActiveMember(ctx.orgId, ctx.actor.accountId)))
      throw new ApiError("forbidden", "This run's actor is no longer authorized");
    await this.publication.assertCurrent();
    const root = await this.profiles.readOwnedRoot(
      ctx.orgId,
      ctx.holderConversationId,
      ctx.actor.accountId,
    );
    const view = await this.facts.view(ctx.orgId, ctx.actor.accountId, root);
    if (view.deviceId !== ctx.deviceId)
      throw new ApiError("device.not_found", "The conversation is not bound to this device");
    await this.facts.preview(
      ctx.orgId,
      ctx.actor.accountId,
      ctx.deviceId,
      root.project_name ?? undefined,
    );
    let unattended = root.automation_id !== null;
    if (ctx.actor.runId && !unattended) {
      const scheduled = await this.runScheduledLocked(
        ctx.holderConversationId,
        ctx.actor.accountId,
        ctx.actor.runId,
      );
      // Attended site actions use the root's profile even after a person joins a scheduled run.
      // Sandbox operation admission keeps its stricter scheduled-run policy.
      unattended =
        scheduled &&
        (opts.crossing !== "site-access" ||
          (await hasUnattendedTaskRun(this.db.db, ctx.actor.runId)));
    }
    const effectiveProfile: PermissionProfile = unattended ? "request-approval" : view.profile;
    const base = await this.baseScopeLocked({
      accountId: ctx.actor.accountId,
      effectiveProfile,
      orgId: ctx.orgId,
      deviceId: ctx.deviceId,
      root,
      holderConversationId: ctx.holderConversationId,
      runId: ctx.actor.runId,
      ...opts,
      enforceSignatureFrame: opts.admission === true,
    });
    const { policy, workingRoot, projectRoot, grant, sandbox } = base;
    const applied = await this.facts.readAppliedEnvironmentLocked({
      orgId: ctx.orgId,
      deviceId: ctx.deviceId,
    });
    // admission's hosts, as the recorded context names them: within an instance's applied outer
    // boundary
    const allowedHosts = hostsWithinOuter(base.allowedHosts, applied?.outerNetwork);
    const grantHosts = hostsWithinOuter(base.grantHosts, applied?.outerNetwork);
    captureGrant?.(
      grant
        ? {
            hosts: grant.hosts.filter((host) => grantHosts.includes(host)).sort(),
            source: { ...grant.source },
          }
        : undefined,
    );
    const taskApproval = Boolean(
      (opts.crossing === "widening" || opts.admission) &&
        view.owner &&
        unattended &&
        ctx.actor.runId &&
        (await unattendedTaskRunOf(this.db.db, ctx.actor.runId)),
    );
    // one verdict for every provider (B-16, B-15): a device without an instance yet is refused
    // here, but provisioning is not an admitted operation: the lifecycle lease creates the
    // instance and records its evidence before the first operation is admitted
    const withheld: WithheldScope | null =
      withheldScope({
        availability: view.availability,
        workingRoot,
        projectPath: projectRoot,
        applied,
      }) ??
      // the recorded context's verdict for an owner working root its machine refuses
      (base.rules && !base.projectWriteAuthority && !writableOf(base.rules).includes(workingRoot)
        ? { state: "unsupported", reason: OWNER_ROOT_REFUSED, cause: RUNTIME_CAUSE }
        : null);
    // whether this call could run outside the sandbox (per-call escalation): the device's
    // outside-sandbox ceiling, which already holds the provider's support for it now
    const escalationRefusal =
      unattended && !taskApproval
        ? ESCALATION_UNATTENDED_WHY
        : withheld
          ? escalationRuntimeWhy(withheld.reason)
          : !view.outsideSandboxCeiling
            ? escalationCeilingWhy({
                layer: sandbox.layer.outsideSandbox,
                boundary: sandbox.boundary,
                description: base.description,
                changeHint: base.changeHint,
              })
            : null;
    const vector = authorityVectorFor(await this.epochs.readLocked(subject), view.owner);
    signal.throwIfAborted();
    if (!view.scopeRevision)
      throw new ApiError("forbidden", "Device permission scope is unavailable");
    return {
      orgId: ctx.orgId,
      rootConversationId: view.rootConversationId,
      conversationId: ctx.holderConversationId,
      deviceId: ctx.deviceId,
      accountId: ctx.actor.accountId,
      runId: call.runId,
      callId: call.callId,
      profile: effectiveProfile,
      profileRevision: view.revision,
      scopeRevision: view.scopeRevision,
      authorityRevision: permissionScopeHash({ scopeRevision: view.scopeRevision, vector }),
      workingRoot,
      projectRoot,
      // a device with an owner writes its rules' roots (the project or the home, the workspace
      // and the conversation's approved directories); one without, its working root
      baseWriteDirectories: base.rules ? writableOf(base.rules) : [workingRoot],
      baseHosts: allowedHosts,
      ...(base.rules && { owner: true, privateHosts: base.rules.privateHosts }),
      ...(base.rules?.approvals && { signedApprovals: base.rules.approvals }),
      ...(base.projectWriteAuthority && { projectWriteAuthority: base.projectWriteAuthority }),
      network: sandboxNetworkOf(sandbox, applied?.outerNetwork),
      boundary: sandbox.boundary,
      outsideSandboxCeiling: view.outsideSandboxCeiling,
      // the view keeps Full access only while its consent covers the device's ceilings
      fullConsent: view.profile === "full-access",
      unattended,
      ...(taskApproval && { taskApproval }),
      ...((!unattended || taskApproval) && base.delegation && { delegation: base.delegation }),
      // the review and admission see the recorded context's verdict, never a wider one
      availability: withheld ?? view.availability,
      admissionRefusal: withheld?.reason ?? null,
      outerNetwork: applied?.outerNetwork ?? null,
      escalationRefusal,
      // the host ceiling a per-call grant is checked against, the one rule the candidate builder,
      // grant issuance and admission read (`policy.network` is its network form: `open-public`
      // for the kernel's bounds; `hostCeiling` keeps the org's exclusions, `hostRefusal` the text)
      policy: {
        ...policy,
        network:
          base.hostCeiling.kind === "any"
            ? { kind: "open-public", hosts: [] }
            : { kind: "allowlist", hosts: [...base.hostCeiling.hosts] },
      },
      hostCeiling: base.hostCeiling,
      hostRefusal: base.hostRefusal,
    };
  }

  /**
   * The actual run of an operation or context read: still this conversation's, triggered by this
   * actor and not ended; true when it serves an automation run (an unattended child or wake
   * included). Shared by admission and the recorded permission context.
   */
  private async runScheduledLocked(
    conversationId: string,
    accountId: string,
    runId: string,
  ): Promise<boolean> {
    const run = await this.db
      .selectFrom("runs")
      .select(["conversation_id", "trigger_account_id", "automation_run_id", "status"])
      .where("id", "=", runId)
      .executeTakeFirst();
    if (
      !run ||
      run.conversation_id !== conversationId ||
      run.trigger_account_id !== accountId ||
      !["running", "queued", "waiting"].includes(run.status)
    )
      throw new ApiError("forbidden", "The operation run is no longer authorized");
    return run.automation_run_id !== null;
  }

  /**
   * The call-independent base authority of a device for one root (B1): the device's policy and
   * owner facts, its working root (the validated project binding, else the recorded or reported
   * workspace) and the restricted base hosts after the owner and organization ceilings, including
   * the run's network grants and an unattended run's explicit task grants. No call expansion, no
   * operation, no provider call. Admission and the recorded permission context both read it here.
   */
  private async baseScopeLocked(input: {
    accountId: string;
    effectiveProfile: PermissionProfile;
    orgId: string;
    deviceId: string;
    root: PermissionRoot;
    holderConversationId: string;
    runId: string | undefined;
    /** A kernel read of the bound project: its root as the working root it becomes once read. */
    projectUsable?: true;
    enforceSignatureFrame?: boolean;
  }) {
    const { orgId, deviceId } = input;
    const { policy, sandbox, hostCeiling, hostRefusal, description, changeHint, owner } =
      await this.facts.readDevice(orgId, deviceId);
    // Resolve once under the authority locks, even on a run's first command.
    const delegation = owner
      ? await liveDelegation(this.db.db, {
          orgId,
          deviceId,
          accountId: input.accountId,
          rootConversationId: input.root.id,
          runId: input.runId,
        })
      : undefined;
    const place = await this.rules.workingPlace(input);
    const { workingRoot, projectRoot } = place;
    const projectWriteAuthority = owner
      ? await this.rules.projectWriteAuthority(orgId, deviceId, place)
      : undefined;
    // a device with an owner: its one rule function, under the locks this transaction holds
    const rules = owner
      ? await this.rules.rulesLocked({
          orgId,
          deviceId,
          rootConversationId: input.root.id,
          runId: input.runId,
          place,
          authority: { delegation, fullAccess: input.effectiveProfile === "full-access" },
          enforceFrame: input.enforceSignatureFrame === true,
          ...(projectWriteAuthority && { project: projectWriteAuthority }),
        })
      : null;
    const grant = input.runId
      ? await this.grants.forExec({ orgId, deviceId, runId: input.runId })
      : undefined;
    // the run's or task's explicit host grants within the per-call ceiling: carried as the exec's
    // grants under any open network too (redundant there, so a later narrowing keeps them working)
    const grantHosts = (grant?.hosts ?? []).filter((host) => hostGrantable(hostCeiling, host));
    // the device sandbox's allowlist plus those grants; an open or closed network names no hosts
    const allowedHosts =
      sandbox.networkMode !== "allowlist" ? [] : [...new Set([...sandbox.hosts, ...grantHosts])];
    return {
      policy,
      description,
      changeHint,
      workingRoot,
      projectRoot,
      projectWriteAuthority:
        projectWriteAuthority?.state === "applied" ? undefined : projectWriteAuthority,
      rules,
      delegation,
      grant,
      grantHosts,
      allowedHosts,
      sandbox,
      hostCeiling,
      hostRefusal,
    };
  }

  /**
   * The base working root of the calling conversation's tree on `deviceId` (see
   * `OperationRulesService.workingPlace`): read without locks as a managed operation's held
   * evidence, and again under the complete authority subject by the managed device context
   * writer, which compares the two. Throws `conflict` when the project binding no longer matches the device.
   */
  async workingRootFor(input: {
    orgId: string;
    deviceId: string;
    conversationId: string;
  }): Promise<string> {
    const root = await this.profiles.readRoot(input.orgId, input.conversationId);
    return (
      await this.rules.workingPlace({
        orgId: input.orgId,
        deviceId: input.deviceId,
        root,
        holderConversationId: input.conversationId,
      })
    ).workingRoot;
  }

  /**
   * The recorded permission context of a run's next request (B1): the same base facts admission
   * reads, projected without any call, operation, grant expansion or provider effect. The caller
   * already holds the complete authority subject (platform, org, device when selected, root) in
   * this transaction; a subject those locks do not cover throws
   * {@link PermissionContextSubjectChanged}. A missing or inaccessible actor, root or run throws
   * (no request is sent); a device this actor cannot use is the logged access refusal; device
   * states admission refuses are unsupported or unprobed contexts without a scope.
   */
  @Transactional({ propagation: "mandatory" })
  async readContextLocked(
    input: PermissionContextSubject,
    signal: AbortSignal,
  ): Promise<PermissionContextV2> {
    signal.throwIfAborted();
    // a run whose trigger account is not the conversation's owner (a group-chat sender, a wake
    // attributed to another member) is not refused: its context is unavailable and it runs without
    // the device, which is never used by another account. A removed or disabled actor keeps the
    // actor refusal (B-19), and the run must be this account's run of this conversation
    let foreign = false;
    let root: PermissionRoot;
    try {
      root = await this.profiles.readOwnedRoot(input.orgId, input.conversationId, input.accountId);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== "conversation.not_found") throw error;
      if (!(await this.isActiveMember(input.orgId, input.accountId)))
        throw new ApiError("forbidden", "This run's actor is no longer authorized");
      root = await this.profiles.readRoot(input.orgId, input.conversationId);
      await this.runScheduledLocked(input.conversationId, input.accountId, input.runId);
      foreign = true;
    }
    const held = (kind: "platform" | "org" | "device" | "root", id: string) => {
      try {
        assertAuthorityHeld(kind, id);
        return true;
      } catch {
        return false;
      }
    };
    if (
      !held("platform", "platform") ||
      !held("org", input.orgId) ||
      !held("root", root.id) ||
      (root.device_id !== null && !held("device", root.device_id))
    )
      throw new PermissionContextSubjectChanged();
    if (!(await this.isActiveMember(input.orgId, input.accountId)))
      throw new ApiError("forbidden", "This run's actor is no longer authorized");
    await this.publication.assertCurrent();
    const scheduled =
      (await this.runScheduledLocked(input.conversationId, input.accountId, input.runId)) ||
      root.automation_id !== null;
    const header = {
      version: 2 as const,
      // only a supported context carries the device sandbox block (below)
      sandbox: null,
      rootConversationId: root.id,
      execution: scheduled ? ("scheduled" as const) : ("interactive" as const),
      inherited: input.conversationId !== root.id,
    };
    const parse = (payload: PermissionContextV2) => {
      signal.throwIfAborted();
      // every supported context this producer records carries its device sandbox block: the
      // block-less form exists only as a stored version 1 context read as version 2
      if ((payload.availability.state === "supported") !== (payload.sandbox !== null))
        throw new Error("A supported permission context must record its device sandbox");
      return PermissionContextV2Schema.parse(payload);
    };
    if (foreign && root.device_id !== null)
      return parse({
        ...header,
        profileRevision: null,
        selectedProfile: null,
        effectiveProfile: null,
        deviceId: null,
        scopeRevision: null,
        authorityRevision: null,
        availability: {
          state: "unavailable",
          cause: "actor-device-access",
          reason: ACTOR_NOT_DEVICE_OWNER_REASON,
        },
        scope: null,
      });
    const { view, access } = await this.facts.viewWithAccess(input.orgId, input.accountId, root);
    const profileCeiling =
      view.allowedProfiles.length !== DEFAULT_ALLOWED_PROFILES.length
        ? { allowedProfiles: view.allowedProfiles }
        : {};
    if (root.device_id === null || access === "no-device")
      return parse({
        ...header,
        ...profileCeiling,
        profileRevision: root.permission_revision,
        selectedProfile: root.permission_profile,
        effectiveProfile: null,
        deviceId: null,
        scopeRevision: null,
        authorityRevision: null,
        availability: {
          state: "unavailable",
          cause: "no-device",
          reason: "Choose a device to run device operations",
        },
        scope: null,
      });
    if (access === "actor-device-access")
      return parse({
        ...header,
        profileRevision: null,
        selectedProfile: null,
        effectiveProfile: null,
        deviceId: null,
        scopeRevision: null,
        authorityRevision: null,
        availability: {
          state: "unavailable",
          cause: "actor-device-access",
          reason: ACTOR_DEVICE_ACCESS_REASON,
        },
        scope: null,
      });
    const deviceId = root.device_id;
    const scopeRevision =
      access === "provider-unavailable"
        ? (await this.facts.scope(input.orgId, deviceId, root.project_path, root.project_name))
            .scopeRevision
        : view.scopeRevision;
    if (!scopeRevision) throw new Error("Device permission scope revision is missing");
    const vector = authorityVectorFor(
      await this.epochs.readLocked({ orgId: input.orgId, deviceId, rootConversationId: root.id }),
      view.owner,
    );
    const effectiveProfile: PermissionProfile = scheduled ? "request-approval" : view.profile;
    const known = {
      ...header,
      ...profileCeiling,
      profileRevision: root.permission_revision,
      selectedProfile: root.permission_profile,
      effectiveProfile,
      deviceId,
      scopeRevision,
      authorityRevision: permissionScopeHash({ scopeRevision, vector }),
    };
    const without = (state: "unsupported" | "unprobed", reason: string) =>
      parse({ ...known, availability: { state, reason }, scope: null });
    const availability = view.availability;
    if (access === "provider-unavailable")
      return without(
        "unsupported",
        availability.state === "supported"
          ? "This device's provider is not available"
          : availability.reason,
      );
    if (availability.state !== "supported") return without(availability.state, availability.reason);
    let base: Awaited<ReturnType<SandboxOperationAuthority["baseScopeLocked"]>>;
    try {
      await this.facts.preview(
        input.orgId,
        input.accountId,
        deviceId,
        root.project_name ?? undefined,
      );
      base = await this.baseScopeLocked({
        accountId: input.accountId,
        effectiveProfile,
        orgId: input.orgId,
        deviceId,
        root,
        holderConversationId: input.conversationId,
        runId: input.runId,
      });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return without("unsupported", error.message);
    }
    const applied = await this.facts.readAppliedEnvironmentLocked({
      orgId: input.orgId,
      deviceId,
    });
    // the hosts admission uses: within an instance's applied outer boundary (B-15)
    const allowedHosts = hostsWithinOuter(base.allowedHosts, applied?.outerNetwork);
    // the verdict admission refuses with (B-16)
    const withheld = withheldScope({
      availability,
      workingRoot: base.workingRoot,
      projectPath: base.projectRoot,
      applied,
    });
    if (withheld) return without(withheld.state, withheld.reason);
    if (applied === null) throw new Error("A supported context needs its applied environment");
    // a device with an owner never writes a working root its machine refuses (a project stored
    // at a system directory, say): no scope is recorded, admission refuses the same way
    if (
      base.rules &&
      !base.projectWriteAuthority &&
      !writableOf(base.rules).includes(base.workingRoot)
    )
      return without("unsupported", OWNER_ROOT_REFUSED);
    if (effectiveProfile === "full-access" && view.consentScope?.deviceId !== deviceId)
      throw new Error("Full access lost its consent inside one authority read");
    const box = base.sandbox;
    const kind = sandboxNetworkOf(box, applied.outerNetwork);
    const hosts =
      kind === "allowlist" ? [...new Set(allowedHosts)].sort(permissionCodePointCompare) : [];
    // the same scope admission builds for every profile ({@link intersectPermissionScope})
    const network =
      kind === "open-public"
        ? ({ kind: "open-public" } as const)
        : hosts.length
          ? ({ kind: "allowlist", hosts } as const)
          : ({ kind: "none" } as const);
    return parse({
      ...known,
      availability: { state: "supported" },
      scope: {
        boundary: box.boundary,
        workingRoot: base.workingRoot,
        filesystem: {
          kind: "scoped",
          // the same roots admission writes: an owner device's rules, else the working root
          writeDirectories: base.rules
            ? writableOf(base.rules).sort(permissionCodePointCompare)
            : box.boundary === "instance"
              ? instanceRoots(base.workingRoot)
              : [base.workingRoot],
        },
        network,
        outerNetwork: applied.outerNetwork,
      },
      sandbox: {
        boundary: box.boundary,
        workingRoot: base.workingRoot,
        network: { kind: network.kind, hostsCount: hosts.length },
        // an instance boundary has no outside: its instance is the outermost boundary
        outsideSandbox: box.boundary === "operation" && box.outsideSandbox,
        ...(base.rules === null &&
          box.projectReach &&
          box.projectReach !== "machine" && { projectReach: box.projectReach }),
        outerNetwork: applied.outerNetwork,
        // a host is granted per call only where each operation carries its own network (an
        // operation boundary whose provider reports `perOperationHosts`)
        perCallHosts: box.perCallHosts,
        // a device with an owner: the owner rules apply (device model simplification, §5.2)
        ...(base.rules !== null && { owner: true }),
      },
    });
  }
}

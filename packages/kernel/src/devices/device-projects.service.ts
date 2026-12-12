import { posix } from "node:path";
import {
  type DeviceProvider,
  isDeviceOfflineError,
  isDeviceProjectName,
  isFileSystemGoneError,
  isProjectPathRefusedError,
  isSandboxGoneError,
  isSandboxScopeDeniedError,
  MAX_DEVICE_SCAN_RESULTS,
  parseSignedApproval,
  type SandboxBrowse,
  statementDigestId,
  ToolError,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { DeviceProtocolError } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { deviceOffline } from "../dial-in/relay.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost, withOrderedLocks } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ownerRootRefusal } from "../sandbox/operation-rules.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { PermissionFacts } from "../sandbox/permission-facts.js";
import { SandboxService } from "../sandbox/sandbox.service.js";
import { SandboxProviderUnreachableError } from "../sandbox/unreachable.js";
import { SignedOps } from "../signing/signed-ops.js";
import { SigningRequests } from "../signing/signing-requests.service.js";
import { DeviceAccess } from "./access.js";
import { deviceNotFound, projectsUnsupported } from "./errors.js";
import {
  baseOf,
  clipped,
  type DeviceProjectScope,
  machineRefusal,
  nameInvalid,
  nameTaken,
  outsideMode,
  tooBroad,
} from "./project-rules.js";
// a path above the owner's home is never stored as a project: the working root would fall back for
// it anyway (project root §4.3), so both use the one rule; the home itself may be one
import { aboveHome } from "./working-root.js";

export type { DeviceProjectScope } from "./project-rules.js";

/** The most projects one device keeps (project root §4.1). */
export const MAX_DEVICE_PROJECTS = 100;

/**
 * What the projects service asks a device: list, scan and stat, never file contents, through the
 * owner browse scope (`SandboxService.withBrowse`: owner-authenticated, no conversation, no Full
 * consent, its roots from the owner's browsing ceiling).
 */
export interface ProjectReader {
  /** The workspace root: the last known one. */
  workspace: string;
  list?: (
    path: string,
    limit: number,
    signal: AbortSignal,
  ) => ReturnType<NonNullable<SandboxBrowse["list"]>>;
  scan?: (base: string, signal: AbortSignal) => ReturnType<NonNullable<SandboxBrowse["scan"]>>;
  stat: (path: string, signal: AbortSignal) => ReturnType<SandboxBrowse["stat"]>;
}

/** The owner browse route's reader: the browse scope's stat / list / scan only. */
export function browseReader(b: SandboxBrowse, workspace: string): ProjectReader {
  return {
    workspace,
    list: (path, limit, signal) => b.list(path, { limit, signal }),
    scan: (base, signal) => b.scan(base, { signal }),
    stat: (path, signal) => b.stat(path, signal),
  };
}

/** A project as the web and the Platform tool see it. */
export interface DeviceProjectView {
  name: string;
  /** The absolute path on the device. */
  path: string;
  createdAt: string;
}

/** `GET /devices/:id/projects`. */
export interface DeviceProjectList {
  /**
   * Every stored project (none when the device offers no projects): the kernel hides none, the
   * provider refuses what it will not serve.
   */
  projects: DeviceProjectView[];
  /** The base a relative path is resolved against: the home the provider reports, else the workspace. */
  base: string | null;
  /** The device offers projects (a machine announcing `projects`, a provider with list / scan). */
  supported: boolean;
}

/** One suggestion of `GET /devices/:id/projects/candidates`. */
export interface DeviceProjectCandidateView {
  /** The absolute path on the device. */
  path: string;
  /** `path` relative to `base` (empty for the base itself), what the add form takes. */
  relativePath: string;
  suggestedName: string;
}

/** `GET /devices/:id/projects/candidates`. */
export interface DeviceProjectCandidates {
  candidates: DeviceProjectCandidateView[];
  base: string | null;
  supported: boolean;
}

type Scope = DeviceProjectScope;
/**
 * A device's projects (project root design §4.1, §4.2, §6): kept in `device_projects`, keyed by the
 * device's id, written only here. Only the device's owner reads or changes them (anyone else gets
 * `device.not_found`). Paths are relative to the base (the home the provider reports, else the
 * workspace); the kernel narrows none below it, only refuses one above the owner's home. The
 * provider is the authority on what it serves: adding asks it with `list` (it may refuse a path
 * with a reason, `device.project_refused`), the suggestions with `scan`, both outside any
 * transaction; the insert then runs in its own, with uniqueness from the primary key.
 */
@Injectable()
export class DeviceProjectsService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(SandboxService)
    private readonly sandbox: Pick<SandboxService, "withBrowse" | "ensureRunningForOwner">,
    @Inject(DeviceAccess) private readonly access: Pick<DeviceAccess, "usable">,
    @Inject(PermissionFacts)
    private readonly facts: Pick<
      PermissionFacts,
      "resolveProjectForBinding" | "projectMatches" | "projectScope"
    >,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Inject(SigningRequests) private readonly signing: SigningRequests,
    @Inject(SignedOps) private readonly signedOps: SignedOps,
  ) {}

  /** Every stored project; see {@link DeviceProjectList}. */
  async list(orgId: string, accountId: string, deviceId: string): Promise<DeviceProjectList> {
    const scope = await this.scope(orgId, accountId, deviceId);
    const rows = await this.db
      .selectFrom("device_projects")
      .select(["name", "path", "created_at"])
      .where("device_id", "=", deviceId)
      .orderBy("name")
      .execute();
    // a device that offers no projects offers none of the stored ones either
    const listed = scope.supported ? rows : [];
    return {
      projects: listed.map((r) => ({
        name: r.name,
        path: r.path,
        createdAt: r.created_at.toISOString(),
      })),
      base: baseOf(scope),
      supported: scope.supported,
    };
  }

  /**
   * The picker's suggestions: one `scan` of the base (never file contents). A device that offers
   * no projects suggests none.
   */
  async candidates(
    orgId: string,
    accountId: string,
    deviceId: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<DeviceProjectCandidates> {
    // ownership is the scope's; whether the provider can serve the device is the browse's
    const scope = await this.scope(orgId, accountId, deviceId);
    if (!scope.supported) {
      return { candidates: [], base: baseOf(scope), supported: false };
    }
    return this.onDevice(orgId, accountId, deviceId, scope, signal, async (r, sig) => {
      const workspace = r.workspace;
      const base = baseOf(scope, workspace);
      const scan = r.scan;
      if (scan === undefined) throw projectsUnsupported();
      let found: { path: string; suggestedName: string }[];
      try {
        found = await scan(base, sig);
      } catch (e) {
        // the base is the device's own workspace or home: a refusal there is not the person's path
        const passed = passThrough(e);
        if (passed !== undefined) throw passed;
        this.log.warn("device projects: the device could not scan", { deviceId, err: e });
        throw unavailable(e);
      }
      // the device's answer is checked again: inside the base, a valid name, bounded
      const candidates = found
        .filter(
          (c) =>
            validateSandboxPathShape(c.path).length === 0 &&
            (c.path === base || c.path.startsWith(base === "/" ? "/" : `${base}/`)) &&
            isDeviceProjectName(c.suggestedName) &&
            // a directory the machine never writes (the home itself, a system directory) is no
            // project on a device with an owner: not offered, as adding it would be refused
            !(
              scope.owner === true &&
              scope.home !== null &&
              ownerRootRefusal(c.path, scope.home, scope.workspace) !== null
            ),
        )
        .slice(0, MAX_DEVICE_SCAN_RESULTS)
        .map((c) => ({
          path: c.path,
          relativePath: relativeTo(base, c.path),
          suggestedName: c.suggestedName,
        }));
      return { candidates, base, supported: true };
    });
  }

  /**
   * The read-only preconditions of {@link add} known before the device is asked (the Platform
   * operation's precheck): the owner, a device that offers projects, a valid and free name when
   * one is given, room for one more.
   */
  async checkAdd(
    orgId: string,
    accountId: string,
    deviceId: string,
    name: string | undefined,
  ): Promise<void> {
    const scope = await this.precheck(orgId, accountId, deviceId, name);
    if (scope.owner) await this.signing.assertAvailable(orgId, accountId, deviceId);
  }

  /** {@link checkAdd}, answering the scope it read. */
  private async precheck(
    orgId: string,
    accountId: string,
    deviceId: string,
    name: string | undefined,
  ): Promise<Scope> {
    await this.access.usable(orgId, accountId, deviceId);
    const scope = await this.scope(orgId, accountId, deviceId);
    if (!scope.supported) throw projectsUnsupported();
    if (name !== undefined && !isDeviceProjectName(name)) throw nameInvalid(name);
    const rows = await this.db
      .selectFrom("device_projects")
      .select("name")
      .where("device_id", "=", deviceId)
      .execute();
    if (name !== undefined && rows.some((r) => r.name === name)) throw nameTaken(name);
    if (rows.length >= MAX_DEVICE_PROJECTS) throw limitReached();
    return scope;
  }

  /**
   * Adds a project: `path` is resolved against the base (the home the provider reports, else the
   * workspace) and must not lie above the owner's home ({@link aboveHome},
   * `device.project_path_too_broad`); `name` defaults to the directory's basename. The device is
   * asked `list(path, { limit: 1 })` first, outside any transaction: an answer (even no entries)
   * is a readable directory, null a missing one, a `ProjectPathRefusedError` the provider refusing
   * it with a reason (`device.project_refused`), another error a file, an unreadable path or one
   * the device's browse scope refused; each is a readable refusal. Then the insert, serialized per
   * device.
   */
  async add(
    orgId: string,
    accountId: string,
    deviceId: string,
    input: { path: string; name?: string; signingRequestId?: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<DeviceProjectView> {
    const scope = await this.precheck(orgId, accountId, deviceId, input.name);
    if (scope.owner) await this.signing.assertAvailable(orgId, accountId, deviceId);
    // a path too broad for any project is refused before the device is leased (a cloud device
    // started): against the last known base; the held instance's base is checked again inside
    const early = baseOf(scope);
    const path = trimSlash(
      posix.normalize(posix.join(early, input.path === "" ? "." : input.path)),
    );
    if (aboveHome(path, scope.home)) throw tooBroad(input.name);
    refuseMachineRoot(scope, path);
    if (scope.owner && input.signingRequestId) {
      if (actorTokenId !== undefined || auditDetail !== undefined)
        throw new ApiError(
          "signature_required",
          "Add this project in Capybara and sign its directory.",
        );
      const name = input.name ?? posix.basename(path);
      if (!isDeviceProjectName(name)) throw nameInvalid(name);
      return withOrderedLocks(
        () => this.lockSubject(orgId, accountId, deviceId),
        () =>
          this.insert(
            orgId,
            accountId,
            deviceId,
            { name, path },
            actorTokenId,
            auditDetail,
            input.signingRequestId,
          ),
      );
    }
    const resolved = await this.onDevice(
      orgId,
      accountId,
      deviceId,
      scope,
      signal,
      async (r, sig) => {
        const path = resolve(scope, r.workspace, input.path, input.name);
        const name = input.name ?? posix.basename(path);
        if (!isDeviceProjectName(name)) throw nameInvalid(name);
        const list = r.list;
        if (list === undefined) throw projectsUnsupported();
        let answer: Awaited<ReturnType<NonNullable<DeviceProvider["list"]>>>;
        try {
          answer = await list(path, 1, sig);
        } catch (e) {
          throw await listFailure(e, r, path, sig, (err, statErr) =>
            this.log.warn("device projects: the device could not list", {
              deviceId,
              err,
              statErr,
            }),
          );
        }
        if (answer === null) throw pathMissing(path);
        return { path, name };
      },
    );
    if (scope.owner) {
      if (actorTokenId !== undefined || auditDetail !== undefined)
        throw new ApiError(
          "signature_required",
          "Add this project in Capybara and sign its directory.",
        );
      const request = await this.signing.offerProjectDirectory(
        orgId,
        accountId,
        deviceId,
        resolved,
      );
      throw new ApiError("signature_required", "Sign the project directory in Capybara.", [
        { signingRequestId: request.id, signingRequest: request },
      ]);
    }
    return withOrderedLocks(
      () => this.lockSubject(orgId, accountId, deviceId),
      () => this.insert(orgId, accountId, deviceId, resolved, actorTokenId, auditDetail),
    );
  }

  /**
   * The owner's live device row, then its permission authority lock: the ordered prelude of the
   * project writes (`withOrderedLocks`), so inside a run's fence (the Platform tool's
   * `devices.add-project` / `devices.remove-project`) they follow the org row and precede the
   * conversation rows. The writes name both again (already held: a re-check).
   */
  @Transactional({ propagation: "mandatory" })
  private async lockSubject(orgId: string, accountId: string, deviceId: string): Promise<void> {
    await this.lockOwn(orgId, accountId, deviceId);
    await this.ceilings.lock({ orgId, deviceId }, "device");
  }

  /** The insert of {@link add}: the owner's live device locked, the count and the name checked. */
  @Transactional()
  private async insert(
    orgId: string,
    accountId: string,
    deviceId: string,
    p: { path: string; name: string },
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
    signingRequestId?: string,
  ): Promise<DeviceProjectView> {
    await this.lockOwn(orgId, accountId, deviceId);
    await this.ceilings.lock({ orgId, deviceId }, "device");
    const count = await this.db
      .selectFrom("device_projects")
      .select(sql<number>`count(*)::int`.as("n"))
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
    if (count.n >= MAX_DEVICE_PROJECTS) throw limitReached();
    const approval = signingRequestId
      ? await this.signing.projectDirectoryResult(orgId, accountId, signingRequestId, {
          deviceId,
          ...p,
        })
      : null;
    if (signingRequestId && !approval)
      throw new ApiError(
        "signature_required",
        "Sign this exact project directory before adding it.",
      );
    const row = await this.db
      .insertInto("device_projects")
      .values({
        device_id: deviceId,
        name: p.name,
        path: p.path,
        created_by: accountId,
        ...(approval && { signature: JSON.stringify(approval) }),
      })
      .onConflict((c) => c.columns(["device_id", "name"]).doNothing())
      .returning(["name", "path", "created_at"])
      .executeTakeFirst();
    if (row === undefined) throw nameTaken(p.name);
    if (approval) {
      // The machine records one approval per directory even when several project names use it.
      await this.db
        .updateTable("device_projects")
        .set({ signature: JSON.stringify(approval) })
        .where("device_id", "=", deviceId)
        .where("path", "=", p.path)
        .where("name", "!=", p.name)
        .execute();
      await this.signedOps.owe(orgId, deviceId, { type: "record", approval });
      await audit(this.db.db, {
        actorAccountId: accountId,
        orgId,
        action: "device.approval_signed",
        target: deviceId,
        detail: { kind: "directory", project: p.name, keyId: approval.keyId },
      });
    }
    await this.ceilings.publishLocked({ orgId, deviceId }, "device", false);
    await audit(this.db.db, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "device.project_added",
      target: deviceId,
      detail: { name: p.name, path: p.path, ...auditDetail },
    });
    return { name: row.name, path: row.path, createdAt: row.created_at.toISOString() };
  }

  /** Removes a project of the owner's device; removing one that is not there succeeds. */
  async remove(
    orgId: string,
    accountId: string,
    deviceId: string,
    name: string,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    await withOrderedLocks(
      () => this.lockSubject(orgId, accountId, deviceId),
      () => this.removeIn(orgId, accountId, deviceId, name, actorTokenId, auditDetail),
    );
  }

  @Transactional()
  private async removeIn(
    orgId: string,
    accountId: string,
    deviceId: string,
    name: string,
    actorTokenId: string | undefined,
    auditDetail: Record<string, unknown> | undefined,
  ): Promise<void> {
    await this.lockOwn(orgId, accountId, deviceId);
    await this.ceilings.lock({ orgId, deviceId }, "device");
    const gone = await this.db
      .deleteFrom("device_projects")
      .where("device_id", "=", deviceId)
      .where("name", "=", name)
      .returning(["path", "signature"])
      .executeTakeFirst();
    if (gone === undefined) return;
    const alias = await this.db
      .selectFrom("device_projects")
      .select("name")
      .where("device_id", "=", deviceId)
      .where("path", "=", gone.path)
      .executeTakeFirst();
    if (gone.signature !== null && !alias) {
      const digest = await statementDigestId(parseSignedApproval(gone.signature).statement);
      await this.signedOps.owe(orgId, deviceId, { type: "revocations", digests: [digest] });
    }
    const roots = await this.db
      .selectFrom("conversations")
      .select("id")
      .where("device_id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("project_name", "=", name)
      .where("project_path", "=", gone.path)
      .execute();
    const affected = new Set(roots.map((r) => r.id));
    await this.ceilings.publishLocked(
      { orgId, deviceId },
      "device",
      (_scope, row) => row.root_conversation_id !== null && affected.has(row.root_conversation_id),
    );
    if (affected.size)
      await this.db
        .updateTable("conversations")
        .set((eb) => ({
          permission_profile: "approve-for-me",
          permission_consent: null,
          permission_revision: eb("permission_revision", "+", 1),
        }))
        .where("id", "in", [...affected])
        .where("org_id", "=", orgId)
        .where("permission_profile", "=", "full-access")
        .execute();
    await audit(this.db.db, {
      actorAccountId: accountId,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "device.project_removed",
      target: deviceId,
      detail: { name, path: gone.path, ...auditDetail },
    });
  }

  /**
   * The project a new conversation of `accountId` binds to (project root §4.3): one of the
   * owner's device's projects. Refused with `device.not_found` (not the caller's device),
   * `device.projects_unsupported`, `device.project_not_found` or `device.project_path_too_broad`.
   * Reads only (the caller's transaction, if any); the device is not asked: its provider enforces
   * what it serves on every access anyway.
   */
  async resolveForBinding(
    orgId: string,
    deviceId: string,
    accountId: string,
    name: string,
  ): Promise<{ name: string; path: string }> {
    return this.facts.resolveProjectForBinding(orgId, deviceId, accountId, name);
  }

  /**
   * Whether the device still keeps the project `name` at `path` (project root §4.3): a binding is
   * the name and the path, so a project removed, or re-added under that name with another path, no
   * longer serves the conversations bound to it. Reads only.
   */
  async keeps(deviceId: string, name: string, path: string): Promise<boolean> {
    return this.facts.projectMatches(deviceId, name, path);
  }

  /**
   * The owner's live device's scope now ({@link scope}), for a run start's read of its bound
   * project (project root §4.4): the mode to read in and whether the device offers projects.
   * Reads only; anyone else's device (or a missing one) → `device.not_found`.
   */
  async scopeFor(orgId: string, accountId: string, deviceId: string): Promise<DeviceProjectScope> {
    return this.scope(orgId, accountId, deviceId);
  }

  /**
   * The owner's live device's scope now: its source, its effective mode
   * (`SandboxService.devicePolicy`: the platform, the org and the device's own choice; for a cloud
   * device never the wider mode an instance awaiting a files reset still runs at), the workspace and home as last reported, and whether it
   * offers projects. Anyone else's device (or a missing one) → `device.not_found`.
   */
  private async scope(orgId: string, accountId: string, deviceId: string): Promise<Scope> {
    return this.facts.projectScope(orgId, accountId, deviceId);
  }

  /**
   * Runs `fn` on the device with a {@link ProjectReader}: the device started for its owner
   * (`SandboxService.ensureRunningForOwner`), then the owner browse (`SandboxService.withBrowse`,
   * as the device's owner, on the instance that runs) with the last known workspace; an instance
   * that stopped in between is `device.not_running`. Kernel refusals (offline, files lost, busy,
   * unavailable) stay as they are; anything else becomes a readable
   * `device.projects_unavailable`, never a 500.
   */
  private async onDevice<T>(
    orgId: string,
    accountId: string,
    deviceId: string,
    scope: DeviceProjectScope,
    signal: AbortSignal,
    fn: (reader: ProjectReader, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    try {
      // a stopped device is started for its owner first
      await this.sandbox.ensureRunningForOwner({ orgId, deviceId, accountId }, signal);
      return await this.sandbox.withBrowse(
        { orgId, deviceId, accountId },
        (b, sig) => fn(browseReader(b, scope.workspace), sig),
        signal,
      );
    } catch (e) {
      if (e instanceof ApiError) throw e;
      // a dial-in device's machine that is not connected: the relay's offline error
      if (isDeviceOfflineError(e)) throw deviceOffline();
      if (e instanceof SandboxProviderUnreachableError) throw providerUnreachable();
      // the answer hides the cause (a provider's text is not for people): ops read it here
      this.log.warn("device projects: the device could not be asked", { deviceId, err: e });
      throw unavailable(e);
    }
  }

  /** Locks the owner's live device row (serializes its project writes); else `not_found`. */
  private async lockOwn(orgId: string, accountId: string, deviceId: string): Promise<void> {
    const row = await this.db
      .selectFrom("devices")
      .select("id")
      .where("id", "=", deviceId)
      .where("org_id", "=", orgId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (row === undefined) throw deviceNotFound();
  }
}

/** A project read on a device whose sandbox provider cannot be reached (the projects routes). */
export const providerUnreachable = (): ApiError =>
  new ApiError(
    "device.projects_unavailable",
    "The device's sandbox provider cannot be reached now; try again shortly",
  );

const limitReached = (): ApiError =>
  new ApiError(
    "device.project_limit_reached",
    `This device already has ${MAX_DEVICE_PROJECTS} projects, the most allowed; remove one first`,
  );

/** `path` without a trailing `/` (except `/` itself). */
const trimSlash = (path: string): string =>
  path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;

/**
 * The absolute path of `relative` against the scope's base (the home its provider reported, else
 * the instance's `workspace`), normalized; refused when the result is not a valid device path or
 * lies above the owner's home (named by `name`, the project's, when given). Where a project may
 * lie below that is the provider's rule.
 */
function resolve(scope: Scope, workspace: string, relative: string, name?: string): string {
  const base = baseOf(scope, workspace);
  const path = trimSlash(posix.normalize(posix.join(base, relative === "" ? "." : relative)));
  if (validateSandboxPathShape(path).length > 0) throw outsideMode(path);
  if (aboveHome(path, scope.home)) throw tooBroad(name);
  refuseMachineRoot(scope, path);
  return path;
}

/**
 * On a device with an owner a project is a write root: a directory its machine never writes
 * (`machineWriteRootRefusal` against the reported home: a system directory, the deny list, a
 * protected path, `/`) is refused as the machine would (`device.project_refused`, with its
 * reason), never stored. Without a reported home the machine alone decides.
 */
function refuseMachineRoot(scope: Scope, path: string): void {
  if (scope.owner !== true || scope.home === null) return;
  const refusal = ownerRootRefusal(path, scope.home, scope.workspace);
  if (refusal !== null) throw machineRefusal(path, refusal);
}

/**
 * An error the projects service passes on as it is: a lost instance or file system (for the
 * sandbox service to handle), a kernel refusal (offline, busy, unavailable), an unreachable
 * provider; a malformed device answer becomes `device.projects_unavailable` (the program's fault).
 * Undefined for anything else.
 */
export function passThrough(e: unknown): unknown {
  if (isSandboxGoneError(e) || isFileSystemGoneError(e) || e instanceof ApiError) return e;
  if (e instanceof SandboxProviderUnreachableError) return e;
  if (e instanceof DeviceProtocolError) {
    return new ApiError(
      "device.projects_unavailable",
      "The device answered in a form this kernel does not accept; update its device program or plugin",
    );
  }
  return undefined;
}

/**
 * The device could not be asked now (a failure on the machine or at the provider, an abort, a lost
 * lease): 503 `device.projects_unavailable`. Only a `ToolError`'s message (the relay's, written for
 * people) is passed on; a provider's own error text is not.
 */
export function unavailable(e: unknown): ApiError {
  return new ApiError(
    "device.projects_unavailable",
    e instanceof ToolError
      ? `The device could not be asked now: ${clipped(e.message)}`
      : "The device could not be asked now; try again shortly",
  );
}

const pathMissing = (path: string): ApiError =>
  new ApiError(
    "device.project_path_missing",
    `${clipped(path)} does not exist on the device; check the path`,
  );

/**
 * What a failed `list(path)` becomes. The kernel narrows no browse (reads are machine-wide on a
 * device with an owner, the whole instance on one without: core#1543), so every refusal is the
 * device's own, `device.project_refused`: a provider's `ProjectPathRefusedError` with its reason
 * (en + zh), the owner browse scope refusing the path with the kernel's reason (the scope gives
 * none the person may read). Any other
 * error alone cannot tell a file or an unreadable directory from a failure on the device, so the
 * device is asked `stat(path)`: a file or a directory it cannot list is the path's problem (422 `device.project_path_unreadable`), a
 * missing path `device.project_path_missing`, and a `stat` that fails too means the device could
 * not be asked (503 `device.projects_unavailable`).
 */
export async function listFailure(
  e: unknown,
  r: ProjectReader,
  path: string,
  signal: AbortSignal,
  logUnavailable: (err: unknown, statErr: unknown) => void,
  /** How the messages name the path (default: the path itself). */
  label: string = path,
): Promise<unknown> {
  const passed = passThrough(e);
  if (passed !== undefined) return passed;
  // the provider refusing the directory states its reason (shown to the person, en + zh); any
  // other text from the machine is not trusted and never reaches the person
  if (isProjectPathRefusedError(e)) {
    return new ApiError("device.project_refused", e.reason.en, [{ reason: e.reason }]);
  }
  // the owner browse scope refusing the path is the device refusing it, without a reason of its
  // own the person may read: the kernel's
  if (isSandboxScopeDeniedError(e)) {
    const reason = {
      en: `The device refused ${clipped(label)}: it does not serve this directory`,
      zh: `设备拒绝了 ${clipped(label)}：它不提供这个目录`,
    };
    return new ApiError("device.project_refused", reason.en, [{ reason }]);
  }
  let st: { size: number; isDir: boolean } | null;
  try {
    st = await r.stat(path, signal);
  } catch (e2) {
    const passed = passThrough(e2);
    if (passed !== undefined) return passed;
    logUnavailable(e, e2);
    return unavailable(e);
  }
  if (st === null) return pathMissing(label);
  return new ApiError(
    "device.project_path_unreadable",
    st.isDir
      ? `${clipped(label)} is a directory the device cannot read`
      : `${clipped(label)} is a file, not a directory`,
  );
}

const relativeTo = (base: string, path: string): string =>
  path === base ? "" : posix.relative(base, path);

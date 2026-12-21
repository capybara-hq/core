import {
  canonicalHost,
  type DeviceProviderDeclarations,
  machineWriteRootRefusal,
  OPERATION_RULES_MAX_PRIVATE_HOSTS,
  OPERATION_RULES_MAX_WRITE_ROOTS,
  type OperationRules,
  parseOperationRules,
  validatePrivateHost,
  validateSandboxPathShape,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { hasUnattendedTaskRun } from "../automations/unattended.js";
import { permissionCodePointCompare } from "../conversations/events.js";
import {
  PermissionProfileStore,
  type PermissionRoot,
} from "../conversations/permission-profile-store.js";
import { type LiveDelegation, liveDelegation } from "../devices/live-delegation.js";
import type { ProjectWriteAuthority } from "../devices/project-confirmation.js";
import { canonicalRoot, workingRootOf as reviewWorkingRootOf } from "../devices/working-root.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { liveConversationDirectories } from "./conversation-directories.js";
import { ownerRefusalOpts } from "./machine-write-roots.js";
import { NetworkGrants } from "./network-grants.js";
import { assertAuthorityHeld, PermissionAuthorityLock } from "./permission-authority-lock.js";
import { PermissionFacts } from "./permission-facts.js";
import { effectiveHosts } from "./public-network.js";
import { withinDirectory } from "./review/permission-candidate.js";

/**
 * Where a conversation works on a device (project root spec §4.3): its working root (the bound
 * project's root when usable, else the workspace), the bound project path when that is the working
 * root (null: free mode, or a bound project worked around in the workspace), and the workspace and
 * owner's home it was decided from.
 */
export interface WorkingPlace {
  workingRoot: string;
  projectRoot: string | null;
  projectName?: string;
  workspace: string;
  /** The owner's home: the provider's reported one, else the workspace's home prefix; null: unknown. */
  home: string | null;
  declarations?: DeviceProviderDeclarations;
}

/** The facts the write roots of a device with an owner are built from ({@link ownerWriteRoots}). */
export interface OwnerWriteFacts {
  deviceId: string;
  place: WorkingPlace;
  /** The root conversation's approved directories on the device (`conversation_device_directories`). */
  directories: readonly { path: string }[];
}

/** An absolute, normalized path the rules may carry (`parseOperationRules` refuses the rest). */
const plainRoot = (path: string): boolean =>
  validateSandboxPathShape(path).length === 0 &&
  (path === "/" || !path.endsWith("/")) &&
  !path.split("/").includes(".");

/** Validate the reported path against the stored device identity, even without a home report. */
export function validOwnerWorkspace(
  deviceId: string,
  { workspace, home }: Pick<WorkingPlace, "workspace" | "home">,
): boolean {
  if (!deviceId || deviceId.includes("/") || !plainRoot(workspace)) return false;
  const suffix = `/.capybara/workspace/${deviceId}`;
  return home === null
    ? workspace.endsWith(suffix)
    : plainRoot(home) && workspace === `${home === "/" ? "" : home}${suffix}`;
}

/** Capability is required even for an empty allowlist. The configured target can be
 * larger than the actual rules installed on this instance, so do not encode it here. */
export function assertNetworkCapability(
  declarations: DeviceProviderDeclarations,
  kind: "open-public" | "allowlist",
): void {
  if (!declarations.owner && kind === "allowlist" && !declarations.egressAllowlist)
    throw new ApiError(
      "device.provider_no_allowlist",
      "This provider cannot enforce the organization's device network allowlist. Choose a device whose provider supports allowlists or ask an admin to review the deviceNetwork setting.",
    );
}

/** Lifecycle and service calls get no conversation or run authority. */
export function baselineRules(
  declarations: DeviceProviderDeclarations,
  network: { kind: "open-public" | "allowlist"; hosts: readonly string[] },
): OperationRules {
  assertNetworkCapability(declarations, network.kind);
  return parseOperationRules({
    writeRoots: declarations.owner ? [] : "instance",
    privateHosts: [],
    publicNetwork:
      declarations.owner || network.kind === "open-public"
        ? "open"
        : { allowlist: effectiveHosts(network.hosts) },
  });
}

/**
 * Why the machine refuses `path` as a write root whatever the kernel sends (`machineWriteRootRefusal`
 * with the device's own free root, `ownerRefusalOpts`: `/`, a system directory, an ancestor of the
 * home, the deny list, a protected path, capybara-device's own tree outside `workspace`), or null.
 * `workspace` is the device's reported workspace. A path the check cannot read counts as refused.
 */
export function ownerRootRefusal(
  path: string,
  home: string,
  workspace: string | null | undefined,
): string | null {
  try {
    return machineWriteRootRefusal(path, home, ownerRefusalOpts(home, workspace));
  } catch {
    return "invalid";
  }
}

/**
 * The directories an operation on a device with an owner may write (device model simplification
 * design, §5.2), sorted and deduplicated:
 * - a conversation with a project: its working root (the project directory, or the workspace while
 *   the project cannot be used) and the workspace;
 * - a conversation without a project (free mode): only the device's workspace
 *   (`~/.capybara/workspace/<deviceId>` on the machine, as the device reports it); the rest of
 *   the home is asked for like any other directory;
 * - in both, the conversation's approved directories until withdrawal.
 *
 * Temporary files are the machine's own rule. A root the machine always refuses (system
 * directories, secrets, protected paths, `/`, an ancestor of the home: {@link ownerRootRefusal})
 * is never named when the home is known, except the workspace: the connection's own working
 * directory, which the machine reported and serves (it lies in its state directory). The base roots come first when the list is capped at
 * {@link OPERATION_RULES_MAX_WRITE_ROOTS}.
 */
export function ownerWriteRoots(f: OwnerWriteFacts): string[] {
  if (!validOwnerWorkspace(f.deviceId, f.place)) return [];
  // free mode: the working root is the workspace itself, so only the workspace
  const base =
    f.place.projectRoot === f.place.workingRoot
      ? [f.place.workingRoot, f.place.workspace]
      : [f.place.workspace];
  const approved = f.directories.map((d) => d.path).sort(permissionCodePointCompare);
  const home = f.place.home;
  const roots: string[] = [];
  for (const root of [...base, ...approved]) {
    if (roots.length >= OPERATION_RULES_MAX_WRITE_ROOTS) break;
    if (!plainRoot(root) || roots.includes(root)) continue;
    // without a known home no root can be checked: only the workspace (fail closed)
    if (
      root !== f.place.workspace &&
      (home === null || ownerRootRefusal(root, home, f.place.workspace) !== null)
    )
      continue;
    roots.push(root);
  }
  return roots.sort(permissionCodePointCompare);
}

/**
 * The private hosts an operation on a device with an owner may reach: the device's remembered
 * hosts plus delegated or reviewed hosts, lowercased, deduplicated and sorted. A grant that is no single
 * private host the rules can carry (a wildcard pattern, a metadata address) is left out: public
 * hosts are open anyway, and metadata never is.
 */
export function ownerPrivateHosts(
  remembered: readonly string[],
  runGrants: readonly string[],
): string[] {
  const hosts = new Set<string>();
  for (const h of [...remembered, ...runGrants]) {
    const host = canonicalHost(h);
    if (validatePrivateHost(host).length === 0) hosts.add(host);
  }
  return [...hosts].sort(permissionCodePointCompare).slice(0, OPERATION_RULES_MAX_PRIVATE_HOSTS);
}

/**
 * The rules of one operation on a device with an owner ({@link OperationRules}): its write roots
 * ({@link ownerWriteRoots}), its private hosts ({@link ownerPrivateHosts}) and the open internet.
 * Running outside the sandbox is added by admission for one approved call only, never here.
 */
export function ownerOperationRules(
  f: OwnerWriteFacts & { remembered: readonly string[]; runGrants: readonly string[] },
): OperationRules {
  return parseOperationRules({
    writeRoots: ownerWriteRoots(f),
    privateHosts:
      f.place.declarations?.privateHosts !== true
        ? []
        : ownerPrivateHosts(f.remembered, f.runGrants),
    publicNetwork: "open",
  });
}

/**
 * The one rule function of a device with an owner (device model simplification design, §6.2 "One
 * rule function"): what every operation on it carries, read from PostgreSQL only, under the
 * device authority lock, never from a platform, org or device setting. Admission
 * (`SandboxOperationAuthority`) and the recorded permission context read the same facts here.
 */
@Injectable()
export class OperationRulesService {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly locks: PermissionAuthorityLock,
    @Inject(PermissionFacts)
    private readonly facts: Pick<PermissionFacts, "readWorkingFacts" | "projectMatches">,
    @Inject(PermissionProfileStore)
    private readonly profiles: Pick<PermissionProfileStore, "readRoot">,

    @Inject(NetworkGrants) private readonly grants: NetworkGrants,
  ) {}

  /**
   * The rules of an operation of `runId` (absent: no run, so no run grants) in the conversation
   * tree rooted at `rootConversationId` on the device with an owner `deviceId`. Takes the
   * complete authority subject (shared) in this transaction; already held, it is a re-check.
   */
  @Transactional()
  async forOperation(input: {
    orgId: string;
    rootConversationId: string;
    deviceId: string;
    runId?: string | undefined;
  }): Promise<OperationRules> {
    const { orgId, rootConversationId, deviceId } = input;
    await this.locks.acquire({ orgId, deviceId, rootConversationId }, { kind: "admit" });
    const root = await this.profiles.readRoot(orgId, rootConversationId);
    if (root.id !== rootConversationId)
      throw new ApiError("forbidden", "Operation rules are read for a root conversation");
    if (root.device_id !== deviceId)
      throw new ApiError("device.not_found", "The conversation is not bound to this device");
    const place = await this.workingPlace({
      orgId,
      deviceId,
      root,
      holderConversationId: rootConversationId,
    });
    return this.rulesLocked({ ...input, place });
  }

  /**
   * {@link forOperation} once the caller holds the complete authority subject and has decided the
   * working place ({@link workingPlace}).
   */
  @Transactional({ propagation: "mandatory" })
  async rulesLocked(input: {
    orgId: string;
    rootConversationId: string;
    deviceId: string;
    runId?: string | undefined;
    place: WorkingPlace;
    authority?: { delegation: LiveDelegation | undefined; fullAccess: boolean };

    project?: ProjectWriteAuthority;
  }): Promise<OperationRules> {
    const { orgId, rootConversationId, deviceId } = input;
    if (!validOwnerWorkspace(deviceId, input.place))
      throw new ApiError(
        "device.unavailable",
        "The reported workspace does not match this device. Reconnect the device and check its home directory.",
      );
    assertAuthorityHeld("device", deviceId);
    assertAuthorityHeld("root", rootConversationId);
    const [directories, remembered, run, root] = await Promise.all([
      liveConversationDirectories(this.db.db, { orgId, rootConversationId, deviceId }),
      this.db
        .selectFrom("device_private_hosts")
        .select(["host", "granted_by"])
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("revoked_at", "is", null)
        .execute(),
      input.runId ? this.grants.runGrants({ orgId, deviceId, runId: input.runId }) : undefined,
      this.profiles.readRoot(orgId, rootConversationId),
    ]);
    const delegation = input.authority
      ? input.authority.delegation
      : await liveDelegation(this.db.db, {
          orgId,
          deviceId,
          accountId: root.account_id,
          rootConversationId,
          runId: input.runId,
        });
    const unattended = !!input.runId && (await hasUnattendedTaskRun(this.db.db, input.runId));
    if (unattended && !delegation?.taskId)
      throw new ApiError("delegation_required", "Confirm an active device grant for this task.");
    const project =
      input.project ?? (await this.projectWriteAuthority(orgId, deviceId, input.place));
    const blocked = project?.state === "missing" ? project.path : undefined;
    return ownerOperationRules({
      deviceId,
      place: blocked ? { ...input.place, workingRoot: input.place.workspace } : input.place,
      directories: directories.filter(
        (d) =>
          (!blocked || (!withinDirectory(d.path, blocked) && !withinDirectory(blocked, d.path))) &&
          (!unattended || delegation?.scope.directories.includes(d.path)),
      ),
      remembered: unattended
        ? []
        : remembered.filter((r) => r.granted_by === root.account_id).map((r) => r.host),
      runGrants: [
        ...(delegation?.scope.hosts ?? []),
        ...(!unattended && run?.source.accountId === root.account_id ? run.hosts : []),
      ],
    });
  }
  async projectWriteAuthority(
    orgId: string,
    deviceId: string,
    place: WorkingPlace,
  ): Promise<ProjectWriteAuthority | undefined> {
    const { projectRoot: path, projectName: name } = place;
    if (!path || path === place.workspace) return;
    const row = await this.db
      .selectFrom("device_projects as p")
      .innerJoin("devices as d", "d.id", "p.device_id")
      .select("p.name")
      .where("d.org_id", "=", orgId)
      .where("d.deleted_at", "is", null)
      .where("p.device_id", "=", deviceId)
      .where("p.name", "=", name ?? "")
      .where("p.path", "=", path)
      .where("p.confirmed_at", "is not", null)
      .executeTakeFirst();
    return { name: name ?? path, path, state: row ? "applied" : "missing" };
  }

  /**
   * The working place of the conversation tree `root` on `deviceId`, decided exactly as the command
   * review decides it (`devices/working-root.ts` `workingRootOf`, permission activation L2): the
   * bound project's root when the root conversation's latest `project_root` snapshot is usable and
   * names that root, else the recorded or reported workspace. A bound project before its first
   * snapshot, an unavailable one and one above the owner's home all work in the workspace (where a
   * project may lie is its provider's rule, checked when it was added), so a call the review judged
   * against the workspace is not stale at admission. Narrowing only: no root other than the
   * binding's or the workspace is ever named. `projectUsable` (a kernel read of the bound project)
   * takes the binding as its snapshot. Admission, the recorded permission context, the managed
   * device context evidence and the owner rules all resolve it here, so none of them can name a
   * wider root than admission. Throws `conflict` when the project binding no longer matches.
   */
  async workingPlace(input: {
    orgId: string;
    deviceId: string;
    root: PermissionRoot;
    holderConversationId: string;
    projectUsable?: true;
  }): Promise<WorkingPlace> {
    const { orgId, deviceId, root } = input;
    const working = await this.facts.readWorkingFacts({
      orgId,
      rootConversationId: root.id,
      holderConversationId: input.holderConversationId,
      deviceId,
    });
    const known = {
      workspace: working.workspace,
      home: working.home,
      ...(working.declarations && { declarations: working.declarations }),
    };
    if (working.declarations?.owner && !validOwnerWorkspace(deviceId, known))
      throw new ApiError(
        "device.unavailable",
        "The reported workspace does not match this device. Reconnect the device and check its home directory.",
      );
    if (
      root.project_name &&
      root.project_path &&
      !(await this.facts.projectMatches(deviceId, root.project_name, root.project_path))
    )
      throw new ApiError("conflict", "The conversation project binding changed");
    if (!root.project_path) return { workingRoot: working.workspace, projectRoot: null, ...known };
    const bound = root.project_path;
    const snapshot = input.projectUsable ? { root: bound, unavailable: false } : working.project;
    // a snapshot of another root than the binding (an older binding's) never names the root
    const usable =
      snapshot != null &&
      !snapshot.unavailable &&
      canonicalRoot(snapshot.root) === canonicalRoot(bound)
        ? { root: bound, unavailable: false }
        : null;
    const workingRoot = reviewWorkingRootOf(usable, known);
    const projectRoot =
      usable !== null && canonicalRoot(workingRoot) === canonicalRoot(bound) ? bound : null;
    return {
      workingRoot,
      projectRoot,
      ...known,
      ...(root.project_name && { projectName: root.project_name }),
    };
  }
}

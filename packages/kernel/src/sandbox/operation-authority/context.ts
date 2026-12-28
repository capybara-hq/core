import type { PermissionProfile } from "@capybara-hq/plugin-sdk";
import {
  ACTOR_DEVICE_ACCESS_REASON,
  ACTOR_NOT_DEVICE_OWNER_REASON,
  type PermissionContextV2,
  PermissionContextV2Schema,
} from "../../conversations/events.js";
import type { PermissionRoot } from "../../conversations/permission-profile-store.js";
import { ApiError } from "../../errors.js";
import { DEFAULT_ALLOWED_PROFILES } from "../device-sandbox-settings.js";
import { authorityVectorFor } from "../permission-authority-epochs.js";
import { assertAuthorityHeld } from "../permission-authority-lock.js";
import {
  type AppliedEnvironment,
  type PermissionContextSubject,
  PermissionContextSubjectChanged,
} from "../permission-context-types.js";
import { type PermissionFacts, permissionScopeHash } from "../permission-facts.js";
import { readBaseScopeLocked, runScheduledLocked } from "./base-scope.js";
import {
  installedNetwork,
  OWNER_ROOT_REFUSED,
  resolveContextNetwork,
  resolveWriteDirectories,
  withheldScope,
  writableOf,
} from "./rules.js";
import type { BaseScope, OperationAuthorityHost } from "./types.js";

type ContextHeader = {
  version: 2;
  sandbox: null;
  rootConversationId: string;
  execution: "scheduled" | "interactive";
  inherited: boolean;
};

type KnownContext = Pick<
  PermissionContextV2,
  | "version"
  | "rootConversationId"
  | "execution"
  | "inherited"
  | "allowedProfiles"
  | "profileRevision"
  | "selectedProfile"
  | "effectiveProfile"
  | "deviceId"
  | "scopeRevision"
  | "authorityRevision"
> & {
  sandbox: null;
};

type ContextView = Awaited<ReturnType<PermissionFacts["viewWithAccess"]>>["view"];

async function resolveContextRoot(
  host: OperationAuthorityHost,
  input: PermissionContextSubject,
): Promise<{ root: PermissionRoot; foreign: boolean }> {
  // A run whose trigger account is not the conversation's owner (a group-chat sender, a wake
  // attributed to another member) is not refused: its context is unavailable and it runs without
  // the device, which is never used by another account. A removed or disabled actor keeps the
  // actor refusal (B-19), and the run must be this account's run of this conversation.
  try {
    const root = await host.profiles.readOwnedRoot(
      input.orgId,
      input.conversationId,
      input.accountId,
    );
    return { root, foreign: false };
  } catch (error) {
    if (!(error instanceof ApiError) || error.code !== "conversation.not_found") throw error;
    if (!(await host.isActiveMember(input.orgId, input.accountId)))
      throw new ApiError("forbidden", "This run's actor is no longer authorized");
    const root = await host.profiles.readRoot(input.orgId, input.conversationId);
    await runScheduledLocked(host.db, input.conversationId, input.accountId, input.runId);
    return { root, foreign: true };
  }
}

function isAuthorityHeld(kind: "platform" | "org" | "device" | "root", id: string): boolean {
  try {
    assertAuthorityHeld(kind, id);
    return true;
  } catch {
    return false;
  }
}

function assertContextLocksHeld(input: PermissionContextSubject, root: PermissionRoot): void {
  if (
    !isAuthorityHeld("platform", "platform") ||
    !isAuthorityHeld("org", input.orgId) ||
    !isAuthorityHeld("root", root.id) ||
    (root.device_id !== null && !isAuthorityHeld("device", root.device_id))
  )
    throw new PermissionContextSubjectChanged();
}

function parseContextPayload(
  payload: PermissionContextV2,
  signal: AbortSignal,
): PermissionContextV2 {
  signal.throwIfAborted();
  // Every supported context this producer records carries its device sandbox block: the
  // block-less form exists only as a stored version 1 context read as version 2.
  if ((payload.availability.state === "supported") !== (payload.sandbox !== null))
    throw new Error("A supported permission context must record its device sandbox");
  return PermissionContextV2Schema.parse(payload);
}

function buildActorUnavailableContext(
  header: ContextHeader,
  reason: string,
  signal: AbortSignal,
): PermissionContextV2 {
  return parseContextPayload(
    {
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
        reason,
      },
      scope: null,
    },
    signal,
  );
}

function buildSupportedContextPayload(input: {
  known: KnownContext;
  base: BaseScope;
  applied: AppliedEnvironment;
  installed: ReturnType<typeof installedNetwork>;
  signal: AbortSignal;
}): PermissionContextV2 {
  const { known, base, applied, installed, signal } = input;
  const box = base.sandbox;
  // The same scope admission builds for every profile (operationRulesFor).
  const { network, hostsCount } = resolveContextNetwork(box.networkMode, installed);
  return parseContextPayload(
    {
      ...known,
      availability: { state: "supported" },
      scope: {
        boundary: box.boundary,
        workingRoot: base.workingRoot,
        filesystem: {
          kind: "scoped",
          // The same roots admission writes: an owner device's rules, else the working root.
          writeDirectories: resolveWriteDirectories(
            base.rules,
            box.boundary,
            base.workingRoot,
            true,
          ),
        },
        network,
        outerNetwork: applied.outerNetwork,
      },
      sandbox: {
        boundary: box.boundary,
        workingRoot: base.workingRoot,
        network: { kind: network.kind, hostsCount },
        // An instance boundary has no outside: its instance is the outermost boundary.
        outsideSandbox: box.boundary === "operation" && box.outsideSandbox,
        ...(base.rules === null &&
          box.projectReach &&
          box.projectReach !== "machine" && { projectReach: box.projectReach }),
        outerNetwork: applied.outerNetwork,
        // A host is granted per call only where each operation carries its own network (an
        // operation boundary whose provider reports `perOperationHosts`).
        perCallHosts: box.perCallHosts,
        bashNetworkHintVersion: 1,
        // A device with an owner: the owner rules apply (device model simplification, §5.2).
        ...(base.rules !== null && { owner: true }),
      },
    },
    signal,
  );
}

async function readSupportedDeviceContext(input: {
  host: OperationAuthorityHost;
  subject: PermissionContextSubject;
  root: PermissionRoot;
  deviceId: string;
  effectiveProfile: PermissionProfile;
  view: ContextView;
  known: KnownContext;
  signal: AbortSignal;
}): Promise<PermissionContextV2> {
  const { host, subject, root, deviceId, effectiveProfile, view, known, signal } = input;
  const without = (state: "unsupported" | "unprobed", reason: string) =>
    parseContextPayload({ ...known, availability: { state, reason }, scope: null }, signal);
  const availability = view.availability;
  if (availability.state !== "supported") return without(availability.state, availability.reason);
  let base: BaseScope;
  try {
    await host.facts.preview(
      subject.orgId,
      subject.accountId,
      deviceId,
      root.project_name ?? undefined,
    );
    base = await readBaseScopeLocked(host, {
      accountId: subject.accountId,
      effectiveProfile,
      orgId: subject.orgId,
      deviceId,
      root,
      holderConversationId: subject.conversationId,
      runId: subject.runId,
    });
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return without("unsupported", error.message);
  }
  const applied = await host.facts.readAppliedEnvironmentLocked({
    orgId: subject.orgId,
    deviceId,
  });
  // The hosts admission uses: within an instance's applied outer boundary (B-15).
  const installed = installedNetwork(base.policy.network, applied?.outerNetwork);
  // The verdict admission refuses with (B-16).
  const withheld = withheldScope({
    availability,
    workingRoot: base.workingRoot,
    projectPath: base.projectRoot,
    applied,
  });
  if (withheld) return without(withheld.state, withheld.reason);
  if (applied === null) throw new Error("A supported context needs its applied environment");
  // A device with an owner never writes a working root its machine refuses (a project stored
  // at a system directory, say): no scope is recorded, admission refuses the same way.
  if (
    base.rules &&
    !base.projectWriteAuthority &&
    !writableOf(base.rules).includes(base.workingRoot)
  )
    return without("unsupported", OWNER_ROOT_REFUSED);
  if (effectiveProfile === "full-access" && view.consentScope?.deviceId !== deviceId)
    throw new Error("Full access lost its consent inside one authority read");
  return buildSupportedContextPayload({ known, base, applied, installed, signal });
}

export async function readPermissionContextLocked(
  host: OperationAuthorityHost,
  input: PermissionContextSubject,
  signal: AbortSignal,
): Promise<PermissionContextV2> {
  signal.throwIfAborted();
  const { root, foreign } = await resolveContextRoot(host, input);
  assertContextLocksHeld(input, root);
  if (!(await host.isActiveMember(input.orgId, input.accountId)))
    throw new ApiError("forbidden", "This run's actor is no longer authorized");
  await host.publication.assertCurrent();
  const scheduled =
    (await runScheduledLocked(host.db, input.conversationId, input.accountId, input.runId)) ||
    root.automation_id !== null;
  const header: ContextHeader = {
    version: 2,
    // Only a supported context carries the device sandbox block (below).
    sandbox: null,
    rootConversationId: root.id,
    execution: scheduled ? "scheduled" : "interactive",
    inherited: input.conversationId !== root.id,
  };
  if (foreign && root.device_id !== null)
    return buildActorUnavailableContext(header, ACTOR_NOT_DEVICE_OWNER_REASON, signal);
  const { view, access } = await host.facts.viewWithAccess(input.orgId, input.accountId, root);
  const profileCeiling =
    view.allowedProfiles.length !== DEFAULT_ALLOWED_PROFILES.length
      ? { allowedProfiles: view.allowedProfiles }
      : {};
  if (root.device_id === null || access === "no-device")
    return parseContextPayload(
      {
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
      },
      signal,
    );
  if (access === "actor-device-access")
    return buildActorUnavailableContext(header, ACTOR_DEVICE_ACCESS_REASON, signal);
  const deviceId = root.device_id;
  // An unsupported context still identifies the selected binding. This marker cannot match
  // a consent fingerprint and obtaining it never needs the unavailable provider's scope.
  const scopeRevision =
    access === "provider-unavailable"
      ? permissionScopeHash({ access, deviceId, projectPath: root.project_path })
      : view.scopeRevision;
  if (!scopeRevision) throw new Error("Device permission scope revision is missing");
  const vector = authorityVectorFor(
    await host.epochs.readLocked({ orgId: input.orgId, deviceId, rootConversationId: root.id }),
    view.owner,
  );
  const effectiveProfile: PermissionProfile = scheduled ? "request-approval" : view.profile;
  const known: KnownContext = {
    ...header,
    ...profileCeiling,
    profileRevision: root.permission_revision,
    selectedProfile: root.permission_profile,
    effectiveProfile,
    deviceId,
    scopeRevision,
    authorityRevision: permissionScopeHash({ scopeRevision, vector }),
  };
  if (access === "provider-unavailable") {
    const reason =
      view.availability.state === "supported"
        ? "This device's provider is not available"
        : view.availability.reason;
    return parseContextPayload(
      { ...known, availability: { state: "unsupported", reason }, scope: null },
      signal,
    );
  }
  return readSupportedDeviceContext({
    host,
    subject: input,
    root,
    deviceId,
    effectiveProfile,
    view,
    known,
    signal,
  });
}

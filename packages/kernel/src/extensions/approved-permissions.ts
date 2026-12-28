/**
 * The single read seam for "what did the deployment approve for this plugin": every kernel
 * consumer outside the approval path itself asks these questions here instead of reading the
 * approval relation directly. The answers come from revision grants (`extension_revision_grants`;
 * extension permission model plan task 1.5a): a live grant (approved or partially revoked) of an
 * exact revision, serving its keys net of the revoked and retired ones. "Deployed" is the
 * revision the deployment runs: an enabled install's current revision (by its package sha512), or
 * the revision a replica status row (not `unloaded`) serves, by its digest (`serving_sha512`: an
 * upgrade waiting for review keeps serving the approved one; a config-declared extension has only
 * replica rows; a replica running an older package of the same version never borrows the newer
 * one's grant). A grant made by `extensionPermissions.autoApprove` (authority `auto`) never counts in
 * an official image or with NODE_ENV=production, as admission refuses it there. Functions answer
 * semantic questions and never hand grant rows to callers; single declarations are tested by their
 * canonical permission key (`permissionKeys`). The module stays free of runtime imports of the
 * approval path (`approvals.ts`, `permission-set.ts`): `StorageService` imports it, and those
 * modules reach storage through `ctx`, which would close an import cycle; the pure comparisons it
 * needs live in `permission-diff.ts`.
 */
export {
  confirmInstallPredecessor,
  type InstallWarmPermit,
  mayPrewarmInstall,
  warmInstallQuery,
} from "./approved-permissions/cutover.js";
export {
  freshReplica,
  grantReachesOrg,
  installedGrantsReachOrg,
  installHasLiveGrant,
  liveGrant,
  REPLICA_STALE_SECONDS_SETTING,
  replicaStaleSeconds,
  revisionsLiveReplicasServe,
  servesKey,
} from "./approved-permissions/predicates.js";
export {
  admittedApprovalCovers,
  approvedClientBuild,
  approvedInstallForDiagnostic,
  approvedInstallKeys,
  approvedRouteResponses,
  deployedPluginDeclaresHook,
  deployedPluginsDeclaringHook,
  everApprovedDataCapability,
  everGrantedPluginNames,
  knownPluginsApprovedForHook,
  queryDeclaredDeviceServices,
  revisionKey,
  servingKeysOf,
} from "./approved-permissions/queries.js";

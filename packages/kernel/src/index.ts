export { SetupService } from "./admin/setup.service.js";
export {
  closeKernelApp,
  createKernelApp,
  type IsolationTestAdmission,
  KERNEL_CHANNEL_FIXTURE,
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  KERNEL_KV_WRITE_FIXTURE,
  KERNEL_SOURCE_FIXTURE_GRANT,
  type KernelAppOptions,
  kernelAppHttp,
  kernelAppPort,
  startKernelApp,
} from "./app.js";
export { type CatalogCli, openCatalogCli } from "./catalog/cli.js";
// The git reader marketplaces use; core's check:bootstrap reads the official marketplace with it.
export {
  GitSourceError,
  type ReadGitTreeOptions,
  readGitTree,
} from "./catalog/git-source.js";
export type { PluginConfirmResult, PluginReview } from "./catalog/plugin-import.js";
export {
  type PluginPackage,
  PluginPackageError,
  type ReadPluginPackageOptions,
  readPluginPackage,
} from "./catalog/plugin-package.js";
export {
  classifyPublisherEvidence,
  normalizePublisherIdentity,
  type PublisherEvidence,
  type PublisherEvidenceOutcome,
  refClass,
  samePublisher,
} from "./catalog/provenance.js";
export { gatewayReplicasKey } from "./channels/supervisor.js";
export {
  autoApproveRefusal,
  isOfficialImage,
  OFFICIAL_IMAGE_MARKER,
} from "./config/auto-approve.js";
export {
  CAPACITY_PRESETS,
  type CapacityConfig,
  type CapacityPreset,
  type IsolatedCapacity,
  resolveCapacity,
} from "./config/capacity-presets.js";
export { envName, renderConfigDocs } from "./config/docs.js";
export { envForProvenance, envOverrides } from "./config/env.js";
export { type ConfigField, changedPaths, configFields, secretValues } from "./config/fields.js";
export { fileSource } from "./config/file-source.js";
export {
  ConfigError,
  type ConfigSource,
  checkConfig,
  loadConfig,
  loadConfigWithSources,
  resolveConfig,
  selectConfigSource,
} from "./config/load.js";
export { createNacosSource, type NacosSourceOptions } from "./config/nacos-source.js";
export {
  type FieldMeta,
  type KernelConfig,
  KernelConfigSchema,
  MARKETPLACE_OFFICIAL_URL_DEFAULT,
  meta,
  PACKAGES_MAX_BYTES_DEFAULT,
} from "./config/schema.js";
export {
  type ConfigSourceKind,
  configSourceKind,
  extensionConfigSources,
} from "./config/sources.js";
export type { ConversationEvent } from "./conversations/events.js";
export { type BusSubscriber, createBus, createBusSubscriber } from "./ctx/bus.js";
export {
  createExtensionContext,
  type KernelDeps,
  type Route,
} from "./ctx/create-ctx.js";
export { createKv } from "./ctx/kv.js";
export { createLock } from "./ctx/lock.js";
export { createQueue } from "./ctx/queue.js";
export {
  createKeyring,
  createSecrets,
  type DerivedKeys,
  type ExtensionDbPasswordSlot,
  generateExtensionDbPassword,
  type Keyring,
  REWRAP_BATCH_SIZE,
  type RewrapResult,
  rewrapToCurrentMasterKey,
  type SealedExtensionDbPassword,
  sealExtensionDbPassword,
  unsealExtensionDbPassword,
} from "./ctx/secrets.js";
export {
  initProvisionerUrlProblem,
  MIN_SPLIT_PG_VERSION_NUM,
  publicConnectMessage,
  splitRolesVersionMessage,
} from "./db/database-roles.js";
export {
  EXTENSION_DB_LOGIN_CHANGED_TOPIC,
  type ExtensionDbConnection,
  type ExtensionDbIdentity,
  extensionConnectionUrl,
  extensionDbIdentity,
  extensionDbLoginReader,
  publishExtensionDbLoginChanged,
} from "./db/extension-db.js";
export { extensionLoginName } from "./db/extension-login-name.js";
export {
  ExtensionLoginError,
  type ExtensionLoginLimits,
  provisionExtensionLogin,
} from "./db/extension-login-provisioner.js";
export { type KernelDatabase, type KernelSchemaDb, kernelDb } from "./db/kernel-schema.js";
export { type MigrationOwner, migrate } from "./db/migrator.js";
export { pluginSchemaName } from "./db/plugin-schema-name.js";
export { createDb } from "./db/pool.js";
export {
  destructiveStatements,
  isDestructiveBody,
  isDestructiveSql,
  type SqlStatement,
  splitSqlStatements,
} from "./db/sql-statements.js";
export { ApiError, ERROR_CODES, type ErrorCode } from "./errors.js";
export { ExtensionAdminOps } from "./extensions/admin-ops.js";
export { ExtensionAdmin, PLUGINS_CHANGED_TOPIC } from "./extensions/admin-view.js";
export {
  type AdmissionGrant,
  type ApprovalDecision,
  admissionGrantOf,
  type PendingExtension,
  planAdmission,
} from "./extensions/admission.js";
export {
  blobKey,
  ExtensionBlobIntegrityError,
  type ExtensionBlobSource,
  ExtensionBlobs,
} from "./extensions/blobs.js";
export {
  type BootstrapEntryResult,
  BootstrapFailedError,
  type BootstrapFailure,
  type BootstrapResult,
  BootstrapService,
} from "./extensions/bootstrap.js";
export {
  BootstrapExtraMismatchError,
  type ExtraManifestTraces,
  hasExtraManifestTraces,
  loadBootstrapManifest,
  type MergedBootstrapManifest,
  mergeBootstrapManifests,
  missingExtraManifestMessage,
  readBootstrapExtraManifest,
} from "./extensions/bootstrap-extra.js";
export {
  BOOTSTRAP_MANIFEST_FILE,
  bootstrapManifestSha256,
  readBootstrapManifest,
} from "./extensions/bootstrap-manifest.js";
export {
  type BootstrapGitPlugin,
  type BootstrapResolveOptions,
  readBootstrapGitPlugin,
  resolveBootstrapPackages,
} from "./extensions/bootstrap-packages.js";
export {
  type ApprovalVia,
  BOOTSTRAP_REVIEW_CONTRACT,
  type BootstrapApproval,
  type BootstrapEntryStatus,
  type BootstrapProfile,
  type BootstrapReview,
  type BootstrapReviewEntry,
  BootstrapReviewError,
  BootstrapReviewService,
  type BootstrapRevisionInput,
  type BootstrapStartGate,
  bootstrapBatchHash,
  bootstrapPinInputs,
  bootstrapRevisionDisplay,
  freshBootstrapReview,
  integrityHex,
} from "./extensions/bootstrap-review.js";
export { type ExtensionCli, openExtensionCli } from "./extensions/cli.js";
export {
  ExtensionDbLoginReconcileModule,
  ExtensionDbLoginReconciler,
  type ExtensionDbReconcileOutcome,
  type InitReconcileResult,
} from "./extensions/db-login-reconcile.js";
export { ExtensionDbLogins } from "./extensions/db-logins.js";
export {
  DEPLOYMENT_SECRETS_ORG,
  type DeploymentConfigField,
  type DeploymentConfigView,
  ExtensionDeploymentConfigService,
  mergeDeploymentConfig,
  PLUGIN_DEPLOYMENT_CONFIG_TOPIC,
  readStoredDeploymentConfig,
  type SecretEntry,
} from "./extensions/deployment-config.js";
// Isolation load harness only (#1519): a call's effective config, resolved as the tool pipeline
// resolves it before every plugin tool call.
export { EffectiveConfigs } from "./extensions/effective-config.js";
export {
  CONFIG_SCHEMA_UNSUPPORTED_KEY,
  describeExecution,
  type ExecutionDecision,
  type ExecutionInput,
  executionDecision,
  fullAccessKeys,
  HOST_NO_ISOLATION_KEY,
  type HostIsolation,
  type RealmPlacement,
} from "./extensions/execution-realm.js";
export {
  assertSecretsReachable,
  ExtensionHost,
  type ExtensionLoadPlan,
  type InspectedExtension,
  type InstalledExtensionLoader,
  type InstallFailureReason,
} from "./extensions/host.js";
export {
  ExtensionUnloadedError,
  type InflightEntry,
  InflightTracker,
  PLUGIN_UNLOADED_TOOL_ERROR,
  PLUGIN_WITHDRAWN_TOOL_ERROR,
  RegistrationWithdrawnError,
  registrationKeys,
  type TrackOptions,
  trackCalls,
} from "./extensions/inflight.js";
export {
  type DesiredExtension,
  type ExtensionInstallRow,
  ExtensionInstalls,
  type IngestSource,
  type PackageReview,
} from "./extensions/installs.js";
export {
  DEFAULT_DISPOSE_TIMEOUT_MS,
  type DisposeOptions,
  ExtensionInstance,
  ImportTracker,
  type LoadDeps,
  loadInstance,
  ManifestMismatchError,
  type Registration,
  type RegistrationKind,
  UPGRADE_WARN_THRESHOLD,
} from "./extensions/instance.js";
export {
  assertIsolatedToolSchema,
  deploymentConfigIsolatable,
  isolatedDeploymentSchema,
  secretMarkMismatches,
  unbrokeredSecretFields,
} from "./extensions/isolated/admission.js";
// Isolation load harness only: `createRpcBudget` and the stream codec of the transport comparison.
export { writeModelStream } from "./extensions/isolated/child-streams.js";
// The load harness resolves a bound provider and measures events at the runtime boundary.
export { isIsolatedPoint } from "./extensions/isolated/cold-start.js";
// Isolation load harness only. These diagnostics have no API stability guarantee.
export {
  type CallbackPressure,
  diagnosticCallContext,
  ISOLATED_CALLBACK_DIAGNOSTICS,
  ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS,
  ISOLATED_CHILD_PAUSE_DIAGNOSTICS,
  ISOLATED_LANE_STOP_DIAGNOSTICS,
  ISOLATED_NET_FETCH_DIAGNOSTICS,
  ISOLATED_PG_ACQUIRE_DIAGNOSTICS,
  ISOLATED_PG_BORROW_DIAGNOSTICS,
  ISOLATED_PG_CONNECT_DIAGNOSTICS,
  ISOLATED_PREFLIGHT_DIAGNOSTICS,
  ISOLATED_PRESSURE_DIAGNOSTICS,
  ISOLATED_REDIS_DIAGNOSTICS,
  ISOLATED_RPC_FRAME_DIAGNOSTICS,
  ISOLATED_SERVING_DIAGNOSTICS,
  ISOLATED_STAGE_DIAGNOSTICS,
  ISOLATED_START_DIAGNOSTICS,
  type IsolatedCallbackDiagnostic,
  type IsolatedChildFrameCodingDiagnostic,
  type IsolatedChildPauseDiagnostic,
  type IsolatedLaneStopDiagnostic,
  type IsolatedNetFetchDiagnostic,
  type IsolatedPgAcquireDiagnostic,
  type IsolatedPgBorrowDiagnostic,
  type IsolatedPgConnectDiagnostic,
  type IsolatedPreflightDiagnostic,
  type IsolatedRedisDiagnostic,
  type IsolatedRpcFrameDiagnostic,
  type IsolatedServingDiagnostic,
  type IsolatedStage,
  type IsolatedStageDiagnostic,
  KERNEL_QUERY_DIAGNOSTICS,
  type KernelQueryDiagnostic,
  type LaneStartSample,
  traceKernelQueries,
} from "./extensions/isolated/diagnostics.js";
// Isolation load harness only (#1519 hardware-derived expectations): the calibration's probe
// container takes a lane's resources, and the `path` benchmarks run the real path code.
export { guardCapacity } from "./extensions/isolated/engine-admission.js";
export {
  extensionContainerOptions,
  SANDBOX_RPC_SOCKET,
  sandboxBind,
} from "./extensions/isolated/engine-policy.js";
// Isolation load harness only (#1519): the `path` benchmarks run each component's real code.
export {
  openPathBenches,
  type PathBench,
  type PathBenchComponent,
} from "./extensions/isolated/path-bench.js";
// Isolation load harness only: the adaptive cap's provisional constants, reported by 2.7a.
export { CAP_DECREASE, CAP_FLOOR, CAP_INCREASE } from "./extensions/isolated/principal-cap.js";
export { createRpcBudget, IsolatedRpcPeer } from "./extensions/isolated/rpc.js";
export {
  // Isolation load harness only (#2245): a failed lane start probe reports the child's reason.
  childErrorDetail,
  decodeFrame,
  encodeFrame,
  RpcByteChunk,
  type RpcFrame,
  readFrameHeader,
} from "./extensions/isolated/rpc-frame.js";
export {
  recordEncoder,
  type StreamConsumer,
  type StreamHandler,
} from "./extensions/isolated/rpc-stream.js";
// Isolation load harness only (#1519): the lane start probe starts a sandbox through the guard
// as a lane start does.
export { startExtensionSandbox } from "./extensions/isolated/sandbox.js";
export {
  ExtensionLifecycle,
  PLUGINS_RECONCILE_JOB,
  PLUGINS_RECONCILE_TOPIC,
} from "./extensions/lifecycle.js";
export {
  ensureMigrated,
  MIGRATE_LOCK_PREFIX,
  type MigrateLockDeps,
  PLUGINS_MIGRATED_TOPIC,
  unrunMigrations,
} from "./extensions/migrate-lock.js";
export {
  EXTENSION_PACKAGE_LIMITS,
  type ExtensionPackage,
  ExtensionPackageError,
  type ExtensionPackageLimits,
  type ExtensionPackageSection,
  extractExtensionPackage,
  HOST_ZOD_VERSION,
  permissionSetOfPackage,
  type ReadExtensionPackageOptions,
  readExtensionPackage,
} from "./extensions/package.js";
export {
  blockingKeys,
  buildPermissionSet,
  computePermissionSet,
  diffPermissions,
  type PermissionSet,
  permissionKeys,
  RAW_EGRESS_PERMISSION_KEY,
  WARNINGS_KEY_PREFIX,
} from "./extensions/permission-set.js";
export {
  type AdminExtensionView,
  type DeploymentExtensionStatus,
  isSensitivePermissionKey,
  type PermissionGroup,
  type PermissionItem,
  permissionGroups,
  permissionKeyItems,
  permissionPurposes,
  reviewHash,
  SENSITIVE_EXTENSION_POINTS,
  type SensitiveReason,
} from "./extensions/permission-view.js";
export { ExtensionRegistry } from "./extensions/registry.js";
export { ExtensionResolveError, resolveExtensions } from "./extensions/resolve.js";
export {
  fullAccessPurpose,
  grantPurposeRows,
  REVIEW_CONTRACT_VERSION,
  type ReviewDisplay,
  type ReviewInput,
  reviewDisplay,
  revisionReviewHash,
} from "./extensions/review-hash.js";
export {
  ExtensionRevisionApprovals,
  type RevisionDecision,
  type RevisionGrantStatus,
  revisionDecisionDetail,
} from "./extensions/revision-approvals.js";
export {
  type ApprovalScope,
  checkGrantRealms,
  ExtensionRevisionGrants,
  type NewRevisionGrant,
  type PurposeRow,
  type RevisionGrant,
  type RevisionIdentity,
} from "./extensions/revision-grants.js";
export {
  type ExtensionLoadStatus,
  type ExtensionSource,
  newReplicaId,
  type PendingReason,
  ReplicaStatusStore,
} from "./extensions/sources.js";
export {
  personalComposeCleanup,
  type StorageCleanupReview,
  type StorageCleanupScope,
} from "./extensions/storage-cleanup-review.js";
export { syncPackage } from "./extensions/sync.js";
export type { KernelHttp, KernelHttpApp } from "./http/app.js";
export { type Account, AccountsModule, AccountsService } from "./identity/accounts.js";
export { type ApiTokenRecord, ApiTokenService } from "./identity/api-tokens.js";
export { audit } from "./identity/audit.js";
export { normalizeLogin, validatePassword } from "./identity/login.js";
export {
  LOGIN_SOURCES_SETTING,
  type LoginSourceSettings,
  LoginSourcesService,
  writeLoginSources,
} from "./identity/login-sources.js";
export { DUMMY_PASSWORD_HASH, hashPassword, verifyPassword } from "./identity/passwords.js";
export {
  type IssuedSession,
  REFRESH_RACE_GRACE_MS,
  SessionService,
} from "./identity/sessions.js";
export {
  DEPLOYMENT_SETTINGS,
  type DeploymentSettings,
  SettingsService,
} from "./identity/settings.js";
export {
  type DeviceEngineCli,
  type DeviceEngineMeasurement,
  type DeviceEnginePairingState,
  openDeviceEngineCli,
} from "./infra/cli/device-engine.js";
export { cleanupLegacyE2b } from "./infra/cli/e2b-legacy.js";
export {
  type KernelCliOptions,
  openKernelCli,
  openKernelCliOverPool,
} from "./infra/cli/kernel-cli.module.js";
export { rewrapMasterKeys } from "./infra/cli/master-key-rewrap.js";
export { reconcileReloginResidual } from "./infra/cli/relogin-residual.js";
export {
  asPlatform,
  currentScope,
  type OrgScope,
  setUnscopedQueryCheck,
  type UnscopedQueryCheck,
  withOrgScope,
} from "./infra/database/org-scope.js";
export type { RlsMode } from "./infra/database/scoped-dialect.js";
export { onProcessFault } from "./infra/health/process-fault.js";
export {
  GUARD_CIRCUIT_LIMIT,
  GUARD_CIRCUIT_WINDOW_MS,
  installProcessGuards,
  type ProcessGuardDeps,
} from "./infra/lifecycle/process-guards.js";
export {
  handleShutdownSignals,
  type ShutdownSignalHandle,
  type ShutdownSignalOptions,
} from "./infra/lifecycle/shutdown-signals.js";
export { stopCronJobs } from "./infra/schedule/stop-cron-jobs.js";
export {
  declaredExtensionNames,
  KERNEL_MIGRATIONS_DIR,
  KERNEL_SCHEMA,
  migrateAll,
  prepareKernelDatabase,
} from "./kernel.js";
export {
  createLogger,
  type KernelLogger,
  LOG_FORMATS,
  LOG_LEVELS,
  type LogFormat,
  type LoggerOptions,
  type LogLevel,
  type LogOutput,
} from "./log.js";
export { createConfiguredLogger, loggerOptionsFromConfig } from "./log-config.js";
export {
  type ContextJob,
  type JobWrapper,
  type LogContext,
  logContext,
  setJobWrapper,
  setTraceContextSource,
  withJobContext,
  withLogContext,
} from "./log-context.js";
export { type Org, OrgsService } from "./orgs/orgs.service.js";
export type { KernelOverride } from "./overrides.js";
export {
  fetchNpmPackage,
  IntegrityMismatchError,
  type NpmFetchConfig,
  NpmFetchError,
  PackageTooLargeError,
} from "./packages/npm.js";
export { fetchOfficialPublisher } from "./packages/official-publisher.js";
// The canonical tgz of a package tree; `capybara-plugin bootstrap` pins git entries with it.
export { packPackageTgz, unpackPackageTgz } from "./packages/tgz.js";
// Test seam: the Platform input-parity test in tools/checks (no runtime caller).
export {
  checkInputParity,
  inputParity,
  type ParityFinding,
  type ParityOperation,
} from "./platform/parity.js";
// Test seam (the parity test builds every operation from these without a Nest app).
export { PLATFORM_OPERATION_PROVIDERS } from "./platform/platform-ops.module.js";
export { PlatformOperations } from "./platform/registry.js";
export { ROUTE_SCHEMAS, type RouteSchemas } from "./platform/route-schemas.js";
export { UNKNOWN_RESULT_TEXT } from "./runtime/context/pairing.js";
export type { AgentLoop, LoopContext, LoopOutcome } from "./runtime/loop.js";
export { MAINTENANCE_QUEUE_NAME } from "./runtime/maintenance-queue.js";
export { ProviderRegistry, prepareModelStream } from "./runtime/providers.js";
export { type OrphanCandidate, queuedRunsWithoutJob } from "./runtime/run-orphan-check.job.js";
export { runJobId } from "./runtime/run-queue.js";
export {
  type DeviceEngineGuardOptions,
  startDeviceEngineGuard,
} from "./sandbox/device-engine-guard/guard.js";
export type { GuardReason } from "./sandbox/device-engine-guard/reasons.js";
export { SANDBOX_SECCOMP_OPT } from "./sandbox/device-engine-guard/seccomp-profile.js";
export { deviceEngineEnrollRefusalMessage } from "./sandbox/device-engine-pairing/refusal.js";
export {
  SANDBOX_DESTROY_JOB,
  SANDBOX_SUSPEND_JOB,
} from "./sandbox/jobs.js";
export { PermissionAuthorityModule } from "./sandbox/permission-authority.module.js";
export { PermissionConfigPublication } from "./sandbox/permission-config-publication.js";
export {
  SANDBOX_LOCK_TTL_MS,
  SandboxService,
  type SandboxUseInfo,
} from "./sandbox/sandbox.service.js";
export {
  MAX_STORAGE_KEY_BYTES,
  StorageKeyError,
} from "./storage/prefix.js";
export {
  PrefixedStorage,
  StorageService,
  type StorageSource,
} from "./storage/storage.service.js";
export {
  SANDBOX_RESTARTED_NOTICE,
  SANDBOX_STARTED_NOTICE,
} from "./tools/builtins/sandbox/common.js";
// Test seam: fixtures that drive a connector session without the tool pipeline issue its
// credential references (`@capybara-hq/testing`'s fixture tests).
export { ConnectorReferences } from "./tools/connector-references.js";

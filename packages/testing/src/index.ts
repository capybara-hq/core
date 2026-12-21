/**
 * Kernel names an extension's kernel-level tests need, re-exported so they import only this
 * package and the SDK: the database helpers and types, and model-visible texts, queue names and
 * keys the kernel owns (assert on them instead of copying their values).
 */
export {
  assertIsolatedToolSchema,
  type ConversationEvent,
  createDb,
  gatewayReplicasKey,
  type KernelConfig,
  type KernelSchemaDb,
  kernelDb,
  MAINTENANCE_QUEUE_NAME,
  runJobId,
  SANDBOX_LOCK_TTL_MS,
  SANDBOX_RESTARTED_NOTICE,
  SANDBOX_STARTED_NOTICE,
  SANDBOX_SUSPEND_JOB,
  UNKNOWN_RESULT_TEXT,
} from "@capybara-hq/kernel";
export { testLarkChannel } from "./channel-fixture.js";
export {
  createFreshDatabase,
  startPostgresContainer,
  startTestPostgres,
  startTestRedis,
  startTestS3,
  TEST_PG_IMAGE,
  TEST_S3_IMAGE,
  TEST_VALKEY_IMAGE,
  type TestContainer,
  type TestPostgresTls,
  type TestS3,
} from "./containers.js";
export {
  type DeviceEngineGuardHarness,
  type DeviceEngineGuardHarnessOptions,
  GUARD_TEST_IMAGES,
  type GuardClient,
  type GuardResponse,
  type GuardTarget,
  type GuardUpgrade,
  guardCallerProof,
  startDeviceEngineGuardHarness,
} from "./device-engine-guard.js";
export {
  type ConformanceOutcome,
  CUT_ALLOWANCE_MS,
  collectFailures,
  DEVICE_PROVIDER_BYPASS_PROBES,
  type DeviceProviderConformanceOptions,
  POLICY_FIXTURE_SKIP,
  runDeviceProviderConformance,
} from "./device-provider-conformance.js";
export {
  DEVICE_SERVICE_ARGV_PROBE,
  DEVICE_SERVICE_ECHO_SCRIPT,
  type DeviceServiceFixture,
  runDeviceServiceConformance,
} from "./device-service-conformance.js";
export {
  createDualReplicaHarness,
  type DualReplicaOptions,
  type ExtraReplicaHandle,
  type ExtraReplicaOptions,
  type Harness,
  REPLICA_HEADER,
  type ReplicaHandle,
  type ReplicaResponse,
  replicaOf,
} from "./dual-replica.js";
export {
  assertExtensionSecretsReachable,
  extensionDeploymentSecretValues,
} from "./extension-config.js";
export {
  FAKE_CHANNEL_BAD_SECRET,
  FAKE_WEBHOOK_SIGNATURE_HEADER,
  type FakeChannelCheckCall,
  type FakeChannelFailMatch,
  type FakeChannelPost,
  type FakeChannelSent,
  type FakeChannelSentFile,
  type FakeChannelServer,
  type FakeChannelServerOptions,
  type FakeChannelStream,
  type FakeChannelUser,
  type FakeDirectoryBook,
  type FakeSenderProfile,
  fakeCardAction,
  fakeDirectoryMember,
  fakeDm,
  fakeGroupMessage,
  fakeWebhookChallenge,
  fakeWebhookEvents,
  signFakeWebhook,
  startFakeChannelServer,
} from "./fake-channel.js";
export {
  FAKE_DIAL_IN_PROTOCOL,
  FakeDialInMachine,
  type FakeDialInMachineOptions,
  type FakeHostRefusal,
  FakeMachineStream,
  fakeHostServiceHandler,
  fakeHostServiceRunning,
  setFakeHostConsent,
  setFakeHostRefusal,
  signInFakeMachine,
} from "./fake-dial-in-machine.js";
export {
  type FakeE2BCall,
  type FakeE2BMatch,
  type FakeE2BOptions,
  type FakeE2BSandbox,
  type FakeE2BServer,
  startFakeE2B,
} from "./fake-e2b.js";
export {
  type FakeGitCommitOptions,
  type FakeGitRequest,
  type FakeGitServer,
  type FakeGitServerOptions,
  startFakeGitServer,
} from "./fake-git-server.js";
export {
  type FakeAccessRule,
  type FakeAdmission,
  type FakeAdmissionRequest,
  type FakeAdmissionResult,
  type FakeClusterResource,
  type FakeExecHandler,
  type FakeExecSession,
  type FakeKubernetes,
  type FakeKubernetesOptions,
  type FakeKubernetesRequest,
  type FakeKubernetesResource,
  type FakeObject,
  type FakeRawResponse,
  type FakeTokenBinding,
  type FakeWatchInfo,
  startFakeKubernetes,
} from "./fake-kubernetes/index.js";
export {
  encryptLarkWebhook,
  type FakeLarkAck,
  type FakeLarkApi,
  type FakeLarkButton,
  type FakeLarkCall,
  type FakeLarkDepartment,
  type FakeLarkFailure,
  type FakeLarkMessage,
  type FakeLarkOptions,
  type FakeLarkServer,
  type FakeLarkUpload,
  type FakeLarkUser,
  findLarkButton,
  larkCardAction,
  larkMessageEvent,
  signLarkWebhook,
  startFakeLark,
} from "./fake-lark.js";
export {
  type FakeMarketplace,
  type FakeMarketplaceRequest,
  startFakeMarketplace,
} from "./fake-marketplace.js";
export {
  type FakeMcpCallInfo,
  type FakeMcpHandlerContext,
  type FakeMcpPrompt,
  type FakeMcpRequest,
  type FakeMcpResource,
  FakeMcpRpcError,
  type FakeMcpServer,
  type FakeMcpServerOptions,
  type FakeMcpTool,
  startFakeMcpServer,
} from "./fake-mcp-server.js";
export {
  type FakeModelServer,
  type FakeRequest,
  type FakeResponse,
  startFakeModelServer,
} from "./fake-model-server.js";
export {
  type FakeNpmPackage,
  type FakeNpmRegistry,
  npmProvenanceAttestations,
  startFakeNpmRegistry,
} from "./fake-npm-registry.js";
export {
  type FakeOAuthClient,
  type FakeOAuthServer,
  type FakeOAuthServerOptions,
  type FakeOidcClaims,
  type FakeTokenRequest,
  startFakeOAuthServer,
} from "./fake-oauth-server.js";
export {
  defaultFakeOpenApiSpec,
  type FakeOpenApiRequest,
  type FakeOpenApiServer,
  type FakeOpenApiServerOptions,
  type FakePet,
  startFakeOpenApiServer,
} from "./fake-openapi-server.js";
export {
  type FakeSlackAck,
  type FakeSlackCall,
  type FakeSlackFailure,
  type FakeSlackFile,
  type FakeSlackMessage,
  type FakeSlackOptions,
  type FakeSlackServer,
  type FakeSlackUser,
  findSlackButton,
  signSlackWebhook,
  slackBlockAction,
  slackDmEvent,
  slackEventCallback,
  slackInteractiveForm,
  slackMentionEvent,
  startFakeSlack,
} from "./fake-slack.js";
export {
  type FakeTelegramBot,
  type FakeTelegramCall,
  type FakeTelegramFailure,
  type FakeTelegramMessage,
  type FakeTelegramOptions,
  type FakeTelegramServer,
  findTelegramButton,
  startFakeTelegram,
  type TgChat,
  type TgUser,
  telegramCallback,
  telegramGroupMessage,
  telegramPrivateMessage,
  telegramWebhookHeaders,
} from "./fake-telegram.js";
export { FIXTURE_PURPOSES_SOURCE, withFixturePurposes } from "./fixture-purposes.js";
export {
  FAKE_EXTENSIONS,
  type FakeExtensionName,
  fakeExtensionDir,
  fakeExtensionEntry,
  type PackedFixture,
  packFixture,
} from "./fixtures.js";
export { runRollingLoad } from "./isolation-load/rolling.js";
export {
  approveBootstrapReview,
  cardRecorded,
  cookieRequest,
  createAgent,
  createConversation,
  createLocalAccount,
  createOrg,
  enableModelProviders,
  enableOrgExtension,
  eventsOf,
  grantPackageRevision,
  joinOrg,
  type KernelApp,
  type KernelRequest,
  type KernelRequestOptions,
  type KernelResponse,
  type LibraryFileUpload,
  login,
  pidOwningLocalPort,
  postMessage,
  sleep,
  startTestKernel,
  TEST_PASSWORD,
  type TestKernel,
  testKernelConfig,
  truncateTables,
  uploadLibraryFile,
  waitFor,
  waitForEvent,
  waitForTerminal,
} from "./kernel-helpers.js";
export { type LoginSourceSeed, seedLoginSources } from "./login-sources.js";
export {
  FAKE_PNG_BASE64,
  isPngBase64,
  pdfBase64,
  pdfSampleWord,
  redPngBase64,
  solidPngBase64,
} from "./media-samples.js";
export {
  compareModelProviderTiers,
  type ModelCase,
  type ModelObservation,
} from "./model-comparison.js";
export {
  type ConformanceTarget,
  checkCacheDeclaration,
  checkCacheWriteTiers,
  checkDeclaredParameters,
  checkToolStream,
  describeModelProviderConformance,
  type IsolatedModelConformance,
  MEDIA_SAMPLES,
  runModelProviderConformance,
  thinkingReplayParams,
} from "./model-conformance.js";
export type { ModelUpstream, PackedModel } from "./packed-model.js";
export {
  describePushProviderConformance,
  type PushConformanceTarget,
  type PushOutcome,
  type PushVendorRequest,
} from "./push-conformance.js";
export {
  prepareRlsTestDb,
  registerTestExtensionNames,
  TEST_MASTER_KEY,
  testDbRolesConfig,
  testDbRolesEnv,
  testExtensionDbUrl,
  testMigrationUrl,
} from "./rls-test-db.js";
export { openSse, type SseClient, type SseMessage } from "./sse.js";
export { cliGuardEnv, readUnscopedReports } from "./unscoped-query-report.js";

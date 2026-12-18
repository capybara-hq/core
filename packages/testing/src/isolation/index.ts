/**
 * `@capybara-hq/testing/isolation`: run plugins on the real isolated extension tier in tests, from
 * published packages only (no core checkout). See `isolation/README.md` in this package for the
 * host setup (a dedicated user-namespaced Docker Engine and a guard state directory).
 */
export { packPluginArchive } from "../fixtures.js";
export { type LibraryFileUpload, uploadLibraryFile } from "../kernel-helpers.js";
export { ENGINE_API, engineGet, type ResolvedRuntimeImage, resolveRuntimeImage } from "./engine.js";
export {
  admissionPoints,
  assertArchivePaths,
  type ExecutionTier,
  executionTierOf,
  expectIsolated,
  ISOLATION_STORAGE_PLUGIN,
  type IsolatedKernelConfigOptions,
  type IsolatedTestKernel,
  type IsolatedTestKernelInput,
  type IsolationNetTarget,
  type IsolationSeamsInput,
  type IsolationTestAdmission,
  isolatedKernelConfig,
  isolatedKernelConfigInput,
  isolationTestSeams,
  startIsolatedTestKernel,
  type UngrantedRevision,
  ungrantedRealms,
} from "./kernel.js";
export {
  type HeldCall,
  type IsolatedReplicaStart,
  isolatedReplicaConfig,
  type ObjectCommand,
  type ObjectScope,
  type ReplicaOp,
  type ToolInvocation,
} from "./replica-ops.js";
export {
  expectStopsServing,
  type IsolatedDualReplica,
  type IsolatedDualReplicaInput,
  type IsolatedReplica,
  startIsolatedDualReplica,
} from "./replicas.js";
export { ISOLATION_RUNTIME_IMAGE } from "./runtime-image.js";
export {
  assertInternalOnly,
  assertLoopbackOnly,
  ENGINE_PROXY_CONFIG,
  ENGINE_PROXY_HOST,
  ENGINE_PROXY_IMAGE,
  type EngineProxy,
  GUARD_MAIN_IN_IMAGE,
  GUARD_PORT,
  type IsolationConfig,
  type IsolationStack,
  type IsolationStackOptions,
  startEngineProxy,
  startInternalNetwork,
  startIsolationStack,
} from "./stack.js";
export { stateDirectoryProblem } from "./state-directory.js";

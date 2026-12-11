/**
 * `@capybara-hq/testing/isolation`: run plugins on the real isolated extension tier in tests, from
 * published packages only (no core checkout). See `isolation/README.md` in this package for the
 * host setup (a dedicated user-namespaced Docker Engine and a guard state directory).
 */
export { packPluginArchive } from "../fixtures.js";
export { ENGINE_API, engineGet, type ResolvedRuntimeImage, resolveRuntimeImage } from "./engine.js";
export {
  assertArchivePaths,
  type ExecutionTier,
  executionTierOf,
  expectIsolated,
  type IsolatedTestKernel,
  type IsolatedTestKernelInput,
  type IsolationSeamsInput,
  type IsolationTestAdmission,
  isolatedKernelConfig,
  isolationTestSeams,
  startIsolatedTestKernel,
} from "./kernel.js";
export { ISOLATION_RUNTIME_IMAGE } from "./runtime-image.js";
export {
  ENGINE_PROXY_CONFIG,
  ENGINE_PROXY_IMAGE,
  GUARD_MAIN_IN_IMAGE,
  GUARD_PORT,
  type IsolationConfig,
  type IsolationStack,
  type IsolationStackOptions,
  startEngineProxy,
  startIsolationStack,
} from "./stack.js";
export { stateDirectoryProblem } from "./state-directory.js";

export type { ExtensionSandbox, SandboxCheck, SandboxProbe } from "./backend.js";
export { SANDBOX_POSTGRES_DIR } from "./engine-policy.js";
export {
  endSandboxSession,
  probeExtensionSandboxChecks,
  readNodeBudget,
  sweepExtensionSandboxOrphans,
} from "./sandbox/engine.js";
export {
  ExtensionSandboxCapacityError,
  ExtensionSandboxError,
  ExtensionSandboxUnconfirmedCleanupError,
} from "./sandbox/errors.js";
export { stagePackage } from "./sandbox/staging.js";
export { type ExtensionSandboxOptions, startExtensionSandbox } from "./sandbox/start.js";

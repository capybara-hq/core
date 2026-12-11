import type {
  SandboxFileScope,
  SandboxNetworkScope,
  SandboxOperationScope,
} from "@capybara-hq/plugin-sdk";

/**
 * The filesystem of an operation scope of a device without an owner (the test fixtures' devices:
 * device-fake and the in-process stubs); a device with an owner gets `rules` instead, which fails
 * the test here.
 */
export function fileScopeOf(scope: SandboxOperationScope): SandboxFileScope {
  if (scope.filesystem === undefined) throw new Error("The scope carries owner rules");
  return scope.filesystem;
}

/** The network of an operation scope of a device without an owner (see {@link fileScopeOf}). */
export function networkScopeOf(scope: SandboxOperationScope): SandboxNetworkScope {
  if (scope.network === undefined) throw new Error("The scope carries owner rules");
  return scope.network;
}

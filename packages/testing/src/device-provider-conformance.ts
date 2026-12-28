/**
 * The `device-provider@2` conformance suite (device model simplification design §6.4): what every
 * provider must refuse and keep, whatever its backend. It drives the provider directly, as the
 * kernel's `SandboxService` does, and validates every exec result with `parseExecResult`.
 *
 * **Command identity.** Each new command has a UUIDv7. Keep it stable across repeated starts,
 * status, tail and kill. These cases exercise fresh tags in retained history. A provider that
 * evicts completed records must durably advance its monotonic issue-time watermark before
 * eviction. A missing tag at or below that watermark answers `too_old` (outcome uncertain, never
 * rerun). Only proof that a command never started permits `unknown`. Provider-specific tests
 * exercise actual eviction and clock rollback. A durable kill prevents delayed starts even
 * after a provider restart. Only `stopped` acknowledges cancellation, never `too_old`.
 *
 * **Bypass probes.** Some cases try what a command could do without cooperating with the
 * provider: a program that writes a file the command text does not name, a request that ignores
 * the proxy variables (`curl --noproxy '*'`), a raw TCP connect. Only real confinement refuses
 * them. A test fixture that enforces the rules by policy (device-fake) runs the suite with
 * `policyFixture: true`, which skips the bypass probes with the reason "policy fixture: not proof
 * of conformance". **A provider is conformant only when it passes the suite without
 * `policyFixture`.**
 *
 * **Where it runs.** Every wait is bounded inside the suite (polling, never a fixed sleep), and the
 * suite sets no per-test timeouts: a real provider (containers, a remote sandbox) runs it in the
 * container test project, whose timeouts fit real processes.
 */

export { checkLegacyOperationKill } from "./device-provider-conformance/command-lifecycle-cases.js";
export { readExecStatus } from "./device-provider-conformance/helpers.js";
export {
  checkE2BMetadata,
  checkMetadataControl,
} from "./device-provider-conformance/isolation-cases.js";
export { probeReader } from "./device-provider-conformance/probe-reader.js";
export {
  checkExpectedSkips,
  collectFailures,
  DEVICE_PROVIDER_BYPASS_PROBES,
  runDeviceProviderConformance,
} from "./device-provider-conformance/runner.js";
export {
  type ConformanceOutcome,
  CUT_ALLOWANCE_MS,
  type DeviceProviderConformanceOptions,
  POLICY_FIXTURE_SKIP,
} from "./device-provider-conformance/types.js";

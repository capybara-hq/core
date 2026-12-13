import { KERNEL_ISOLATION_TEST_SEAMS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";

/**
 * The extension points the isolated test harness treats as isolatable for one plugin (TESTS ONLY).
 * The only source is {@link KERNEL_ISOLATION_TEST_SEAMS} on the `KernelAppOptions` a test passes:
 * no manifest, config, catalog, CLI or HTTP input reaches it, and the kernel never sets it.
 *
 * The points are derived from the plugin's admission flags, never listed freely:
 * `conversationTargetFixture` gives `conversation-target@1`,
 * `identitySourceFixture` gives `identity-source@1`, `pushProviderFixture` gives `push-provider@1`,
 * `objectStoreFixture` gives `object-store@1` with its two host-only credential fields.
 * The execution decision ({@link ExecutionInput.testIsolatedPoints}) only drops those points'
 * provider forcing keys; it never adds a realm. Undefined when the plugin is not named in the seam
 * or names no point flag, so every other plugin is decided exactly as without the seam.
 */
export function testIsolatedPointsFor(
  options: KernelIsolationTestSeams | undefined,
  plugin: string,
): string[] | undefined {
  const admission = options?.[KERNEL_ISOLATION_TEST_SEAMS]?.admission;
  if (!admission || !Object.hasOwn(admission, plugin)) return undefined;
  const flags = admission[plugin];
  const points: string[] = [];
  if (flags?.identitySourceFixture === true) points.push("identity-source@1");
  if (flags?.channelFixture === true) points.push("channel@1");
  if (flags?.conversationTargetFixture === true) points.push("conversation-target@1");
  if (flags?.pushProviderFixture === true) points.push("push-provider@1");
  if (flags?.objectStoreFixture === true) points.push("object-store@1");
  return points.length > 0 ? points : undefined;
}

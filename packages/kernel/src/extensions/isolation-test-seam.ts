import { KERNEL_ISOLATION_TEST_SEAMS, type KernelIsolationTestSeams } from "../lifecycle/tokens.js";

/**
 * The extension points the isolated test harness treats as isolatable for one plugin (TESTS ONLY).
 * The only source is {@link KERNEL_ISOLATION_TEST_SEAMS} on the `KernelAppOptions` a test passes:
 * no manifest, config, catalog, CLI or HTTP input reaches it, and the kernel never sets it.
 *
 * The points are derived from the plugin's admission flags, never listed freely:
 * `identitySourceFixture` gives `identity-source@1`, `pushProviderFixture` gives `push-provider@1`,
 * `httpRoutesFixture` gives {@link HTTP_ROUTES_TEST_POINT}.
 * `connectorFixture` gives `connector@1`, `webFetchFixture` gives `web-fetch@1`,
 * `embedsFixture` gives {@link EMBEDS_TEST_POINT}.
 * The execution decision ({@link ExecutionInput.testIsolatedPoints}) only drops those points'
 * provider forcing keys; it never adds a realm. Undefined when the plugin is not named in the seam
 * or names neither flag, so every other plugin is decided exactly as without the seam.
 */
/**
 * The fixture "point" of `httpRoutesFixture` (plan task 3.2a): the execution decision treats the
 * plugin's `permissions.http` keys as fitting isolation. Tests only.
 */
export const HTTP_ROUTES_TEST_POINT = "permissions.http";

/**
 * The fixture "point" of `embedsFixture` (P3.2, the prerequisite of 3.3a): the execution decision
 * treats the plugin's `ui.embed` keys as fitting isolation. Tests only.
 */
export const EMBEDS_TEST_POINT = "ui.embed";

export function testIsolatedPointsFor(
  options: KernelIsolationTestSeams | undefined,
  plugin: string,
): string[] | undefined {
  const admission = options?.[KERNEL_ISOLATION_TEST_SEAMS]?.admission;
  if (!admission || !Object.hasOwn(admission, plugin)) return undefined;
  const flags = admission[plugin];
  const points: string[] = [];
  if (flags?.identitySourceFixture === true) points.push("identity-source@1");
  if (flags?.pushProviderFixture === true) points.push("push-provider@1");
  if (flags?.httpRoutesFixture === true) points.push(HTTP_ROUTES_TEST_POINT);
  if (flags?.connectorFixture === true) points.push("connector@1");
  if (flags?.webFetchFixture === true) points.push("web-fetch@1");
  if (flags?.embedsFixture === true) points.push(EMBEDS_TEST_POINT);
  return points.length > 0 ? points : undefined;
}

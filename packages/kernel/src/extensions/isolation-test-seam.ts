import type { PluginExtensionSection } from "@capybara-hq/plugin-sdk";
import {
  KERNEL_CHANNEL_FIXTURE,
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelFixtureTrust,
  type KernelIsolationTestSeams,
} from "../lifecycle/tokens.js";
import { DEVICE_ACCESS_SEAM_ENTRY } from "./execution-realm.js";
import type { IsolatedSectionGrant } from "./isolated/admission.js";
import { MODEL_FIXTURE_PLUGINS } from "./isolated/model-fixture-names.js";

type Revision = { plugin: string; version: string; sha512: string | null };

/** The pin comes from the test host. The identity comes from the reviewed archive. */
export function modelFixtureFor(options: KernelIsolationTestSeams | undefined, revision: Revision) {
  if (!options || !Object.hasOwn(options, KERNEL_ISOLATION_TEST_SEAMS)) return undefined;
  const seam = options[KERNEL_ISOLATION_TEST_SEAMS];
  if (!seam || !Object.hasOwn(seam, "modelProviderFixture")) return undefined;
  const pin = seam.modelProviderFixture;
  if (
    !pin ||
    !(
      (pin.plugin === MODEL_FIXTURE_PLUGINS.fake && pin.embeddingModel === "emb-1") ||
      (pin.plugin === MODEL_FIXTURE_PLUGINS.load &&
        pin.version === "0.1.0" &&
        !Object.hasOwn(pin, "embeddingModel"))
    ) ||
    pin.point !== "model-provider@2" ||
    typeof pin.version !== "string" ||
    !pin.version ||
    typeof pin.sha512 !== "string" ||
    !/^[0-9a-f]{128}$/.test(pin.sha512) ||
    revision.plugin !== pin.plugin ||
    revision.version !== pin.version ||
    revision.sha512 !== pin.sha512
  )
    return undefined;
  return Object.freeze({ ...pin });
}

const MODEL_FIXTURE_SECTION = Symbol("model fixture section");
export interface ModelFixtureGrant {
  [MODEL_FIXTURE_SECTION]?: PluginExtensionSection;
}
export function admitsModelFixture(grant: ModelFixtureGrant, section: PluginExtensionSection) {
  return grant[MODEL_FIXTURE_SECTION] === section;
}

/**
 * The seam's admission flags of a plugin (TESTS ONLY), never `deviceFullAccess`: only a live
 * revision grant acknowledges the device realm (wiring design, "Realm placement"), so a flag cast
 * into the seam is dropped here, at its one source (#2278 M2).
 */
export function testAdmissionFor(
  options: KernelIsolationTestSeams | undefined,
  plugin: string,
): IsolatedSectionGrant | undefined {
  const grant = options?.[KERNEL_ISOLATION_TEST_SEAMS]?.admission?.[plugin];
  if (grant === undefined) return undefined;
  // the seam's type has no such flag: a cast one is dropped all the same
  const { deviceFullAccess: _forged, ...flags } = grant as IsolatedSectionGrant;
  return flags;
}

/** Preserve other test grants. Only a verified config archive receives a section-bound exception. */
export function testSectionGrantFor(
  options: KernelIsolationTestSeams | undefined,
  plugin: string,
  source: { section: PluginExtensionSection; sha512?: string | undefined },
): IsolatedSectionGrant | undefined {
  const grant = testAdmissionFor(options, plugin);
  const { section, sha512 } = source;
  const { name, version } = section.manifest;
  if (name !== plugin || !sha512 || !modelFixtureFor(options, { plugin, version, sha512 }))
    return grant;
  return { ...grant, [MODEL_FIXTURE_SECTION]: section };
}

/**
 * The extension points the isolated test harness treats as isolatable for one plugin (TESTS ONLY).
 * The only source is {@link KERNEL_ISOLATION_TEST_SEAMS} on the `KernelAppOptions` a test passes:
 * no manifest, config, catalog, CLI or HTTP input reaches it, and the kernel never sets it.
 *
 * A model fixture also requires a matching archive identity. A name alone is insufficient.
 * The other points are derived from the plugin's admission flags, never listed freely:
 * `conversationTargetFixture` gives `conversation-target@1`,
 * `identitySourceFixture` gives `identity-source@1`, `pushProviderFixture` gives `push-provider@1`,
 * `deviceAccessFixture` gives the seam entry `device-access` (`DEVICE_ACCESS_SEAM_ENTRY`), which
 * drops the server forcing keys of the device-access families but not the host family's
 * (`objectStoreFixture` gives nothing since catalog 15 marks `object-store@1`).
 * The execution decision ({@link ExecutionInput.testIsolatedPoints}) only drops those points'
 * provider forcing keys; it never adds a realm. Undefined when the plugin is not named in the seam
 * or names no point flag, so every other plugin is decided exactly as without the seam.
 */
export function testIsolatedPointsFor(
  options: KernelIsolationTestSeams | undefined,
  identity: string | Revision,
): string[] | undefined {
  const admission = options?.[KERNEL_ISOLATION_TEST_SEAMS]?.admission;
  const plugin = typeof identity === "string" ? identity : identity.plugin;
  const flags = admission && Object.hasOwn(admission, plugin) ? admission[plugin] : undefined;
  const points: string[] = [];
  if (typeof identity !== "string" && modelFixtureFor(options, identity))
    points.push("model-provider@2");
  if (flags?.identitySourceFixture === true) points.push("identity-source@1");
  if (flags?.channelFixture === true) points.push("channel@1");
  if (flags?.conversationTargetFixture === true) points.push("conversation-target@1");
  if (flags?.pushProviderFixture === true) points.push("push-provider@1");
  if (flags?.deviceProviderFixture === true) points.push("device-provider@2");
  if (flags?.deviceAccessFixture === true) points.push(DEVICE_ACCESS_SEAM_ENTRY);
  return points.length > 0 ? points : undefined;
}

/**
 * In-process `device-e2b` is refused by name (spec §2, D1). Until the 5.3a marking the refusal
 * holds only while the seam isolates `device-e2b`'s provider, so the released in-process plugin
 * keeps working in production. 5.3a drops the seam condition.
 */
export function inProcessE2bRefused(
  options: KernelIsolationTestSeams | undefined,
  plugin: string,
  isolated: boolean,
): boolean {
  if (isolated || plugin !== "device-e2b") return false;
  return testIsolatedPointsFor(options, plugin)?.includes("device-provider@2") === true;
}

/** Source fixtures have no archive digest. Pin the actual setup function and file URL
 * in the replica, as well as the expected plugin and version. Never admit installs. */
export function channelFixtureFor(
  options: KernelFixtureTrust,
  manifest: { name: string; version: string; setup: unknown },
  entryUrl: string,
) {
  if (
    !Object.hasOwn(options, KERNEL_FIXTURE_TRUST) ||
    options[KERNEL_FIXTURE_TRUST] !== true ||
    !Object.hasOwn(options, KERNEL_CHANNEL_FIXTURE)
  )
    return;
  const pin = options[KERNEL_CHANNEL_FIXTURE];
  if (
    pin?.point !== "channel@1" ||
    !["slack", "telegram", "lark"].includes(pin.plugin) ||
    pin.plugin !== manifest.name ||
    !pin.version ||
    pin.version !== manifest.version ||
    !entryUrl.startsWith("file:") ||
    entryUrl !== pin.entryUrl ||
    typeof pin.setup !== "function" ||
    pin.setup !== manifest.setup ||
    typeof pin.origin !== "string" ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(pin.origin) ||
    !URL.canParse(pin.origin) ||
    new URL(pin.origin).origin !== pin.origin
  )
    return;
  return Object.freeze({ plugin: pin.plugin, origin: pin.origin });
}

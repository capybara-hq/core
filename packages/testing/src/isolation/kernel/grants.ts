import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  asPlatform,
  bootstrapRevisionDisplay,
  ExtensionRevisionGrants,
  type IsolationTestAdmission,
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelConfig,
  type KernelLogger,
  openExtensionCli,
  readExtensionPackage,
  revisionReviewHash,
} from "@capybara-hq/kernel";
import {
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_SERVICE_NAME_RE,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";

/**
 * The isolation test seam's fixture points of an admission, in the order of the kernel's
 * `testIsolatedPointsFor` (extensions/isolation-test-seam.ts): keep the two in step.
 */
export function admissionPoints(flags: IsolationTestAdmission | undefined): string[] | undefined {
  const points: string[] = [];
  if (flags?.identitySourceFixture === true) points.push("identity-source@1");
  if (flags?.pushProviderFixture === true) points.push("push-provider@1");
  return points.length > 0 ? points : undefined;
}

/** Return the realms the test operator has not explicitly acknowledged. */
export function ungrantedRealms(
  realms: Readonly<Record<string, unknown>>,
  flags: IsolationTestAdmission | undefined,
  services?: readonly string[],
): string[] {
  if (services !== undefined) {
    if (!Array.isArray(services) || !services.length) {
      throw new Error("deviceHostServices requires a non-empty array of service names");
    }
    const expected = new Set<string>();
    for (const name of services) {
      if (typeof name !== "string" || !DEVICE_SERVICE_NAME_RE.test(name)) {
        throw new Error("deviceHostServices requires valid service names");
      }
      const key = DEVICE_HOST_KEY_PREFIX + name;
      if (expected.has(key)) throw new Error(`deviceHostServices: duplicate service ${name}`);
      expected.add(key);
    }
    const actual = realms.device;
    if (
      !Array.isArray(actual) ||
      actual.length !== expected.size ||
      !Array.from(actual).every((key) => expected.delete(key))
    ) {
      throw new Error(
        `deviceHostServices (${services.join(", ")}) must match the reviewed device keys exactly (${JSON.stringify(actual ?? [])})`,
      );
    }
  }
  return Object.keys(realms)
    .filter((realm) => !(realm === "browser" && flags?.browserFullAccess === true))
    .filter((realm) => !(realm === "device" && services !== undefined))
    .sort();
}

/** One archive the harness did not grant, and the full-access realms that kept it out. */
export interface UngrantedRevision {
  plugin: string;
  realms: string[];
}

async function reviewAndGrantArchive(
  config: KernelConfig,
  grants: ExtensionRevisionGrants,
  file: string,
  admissionMap: ReadonlyMap<string, IsolationTestAdmission>,
  deviceHostServicesMap: ReadonlyMap<string, readonly string[]>,
): Promise<UngrantedRevision | undefined> {
  const bytes = new Uint8Array(await readFile(file));
  const pkg = await readExtensionPackage(bytes, {
    maxBytes: config.packages.maxBytes,
    hostSdkVersion: SDK_VERSION,
  });
  const name = pkg.section.name;
  const sha512 = createHash("sha512").update(bytes).digest("hex");
  const flags = admissionMap.get(name);
  const points = admissionPoints(flags);
  const display = bootstrapRevisionDisplay(
    {
      name,
      version: pkg.section.version,
      origin: "config",
      required: true,
      builtin: true,
      scope: "all",
      sha512,
      artifact: { kind: "extension", pkg },
    },
    {
      host: "available",
      authority: "operator",
      previous: undefined,
      ...(points !== undefined && { testIsolatedPoints: points }),
    },
  );
  const refused = ungrantedRealms(display.execution.realms, flags, deviceHostServicesMap.get(name));
  if (refused.length > 0) return { plugin: name, realms: refused };
  // as the CLI refuses: a review with keys the catalog does not know can never be confirmed
  if (!display.execution.confirmable) {
    throw new Error(
      `${name} cannot be approved: permission keys the catalog does not know (${display.unknownKeys.join(", ")})`,
    );
  }
  if (display.missingPurposes.length > 0) {
    throw new Error(
      `${name} lacks purposes for ${display.missingPurposes.join(", ")}: it cannot be approved`,
    );
  }
  await asPlatform("isolated test harness records an isolated revision grant", () =>
    grants.record({
      revision: { plugin: name, version: pkg.section.version, sha512 },
      purposes: display.rows.map(({ key, zh, en }) => ({ key, zh, en })),
      realms: display.execution.realms,
      reviewHash: revisionReviewHash(display),
      approvalScope: { mode: "all" },
      source: "operator_cli",
      publisher: { evidence: "none" },
      approvedBy: null,
    }),
  );
  return undefined;
}

/**
 * Records the operator grant (`operator_cli`, as `capybara bootstrap approve` would) of each
 * config-declared archive whose review, on this isolation-configured host and with the test seam's
 * fixture points, asks for no full access beyond what its admission allows. An archive that needs
 * more gets no grant: like an unapproved revision in production, the kernel's start gate refuses
 * to serve it. Returns those archives.
 */
export async function grantIsolatedRevisions(
  config: KernelConfig,
  archives: readonly string[],
  admission: Readonly<Record<string, IsolationTestAdmission>>,
  logger: KernelLogger,
  deviceHostServices: Readonly<Record<string, readonly string[]>> = {},
): Promise<UngrantedRevision[]> {
  const ungranted: UngrantedRevision[] = [];
  const admissionMap = new Map(Object.entries(admission));
  const deviceHostServicesMap = new Map(Object.entries(deviceHostServices));
  const cli = await openExtensionCli(config, logger, {
    [KERNEL_ISOLATION_TEST_SEAMS]: { admission },
  });
  try {
    const grants = cli.app.get(ExtensionRevisionGrants);
    for (const file of archives) {
      const refused = await reviewAndGrantArchive(
        config,
        grants,
        file,
        admissionMap,
        deviceHostServicesMap,
      );
      if (refused !== undefined) ungranted.push(refused);
    }
  } finally {
    await cli.close();
  }
  return ungranted;
}

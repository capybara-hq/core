/** Injection tokens of the kernel application (`KernelModule`) itself. */

/** The `KernelAppOptions` the application was built with. */
export const KERNEL_APP_OPTIONS = Symbol("KERNEL_APP_OPTIONS");

/** Internal switch for vetted repository test fixtures. It has no config or CLI representation. */
export const KERNEL_FIXTURE_TRUST = Symbol("KERNEL_FIXTURE_TRUST");
/**
 * What an isolated test admission may grant a config-declared archive beside its isolated server,
 * keyed by plugin name ({@link KERNEL_ISOLATION_TEST_SEAMS}).
 */
export interface IsolationTestAdmission {
  /** Its client entry, client permission and UI components run in the page beside it. */
  browserFullAccess?: true;
  /** `identity-source@1` runs isolated before the catalog marks it isolatable (2.5a). */
  identitySourceFixture?: true;
  /** `push-provider@1` runs isolated before the catalog marks it isolatable (2.5b). */
  pushProviderFixture?: true;
}

/**
 * Internal switch for the isolated plugin test harness (`@capybara-hq/testing/isolation`): admit
 * config-declared archives to the isolated tier with the grants of {@link IsolationTestAdmission},
 * as the plan's "test config forces isolation" requires. Like {@link KERNEL_FIXTURE_TRUST}, it has
 * no config, environment or CLI representation, the kernel never sets it, and a kernel started
 * without it refuses the same manifests. It cannot be combined with `KERNEL_FIXTURE_TRUST`.
 */
export const KERNEL_ISOLATION_TEST_SEAMS = Symbol("KERNEL_ISOLATION_TEST_SEAMS");
export type KernelIsolationTestSeams = {
  readonly [KERNEL_ISOLATION_TEST_SEAMS]?: {
    readonly admission?: Readonly<Record<string, IsolationTestAdmission>>;
    /**
     * Reviewed hostnames the kernel's extension egress (`ctx.net`, the identity broker's exchange
     * and JWKS reads, the push broker) resolves to a local fake, and the test CA its TLS trusts.
     * Only these hostnames skip DNS and the private-address check; link-local stays refused, and
     * every other destination follows the ordinary rules.
     */
    readonly net?: {
      readonly hosts: Readonly<Record<string, readonly string[]>>;
      readonly ca?: string;
    };
  };
};

export type KernelFixtureTrust = {
  readonly [KERNEL_FIXTURE_TRUST]?:
    | true
    | {
        config: true;
        installDigests: readonly string[];
      };
};

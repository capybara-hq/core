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
  /**
   * Its client entry, client permission and UI components run in the page beside it. Unlike the
   * other flags, this widens the browser realm's admission: it is an explicit grant of browser full
   * access inside a test kernel, used only to exercise plugins with a client (an in-page theme), and
   * stands for no review outcome.
   */
  browserFullAccess?: true;
  /**
   * `identity-source@1` ran isolated before the catalog marked it isolatable. Since catalog 11
   * (2.5a) it changes nothing; it stays accepted, like `pushProviderFixture`, until the plugins
   * repository's isolated tests stop passing it.
   */
  identitySourceFixture?: true;
  /**
   * `push-provider@1` ran isolated before the catalog marked it isolatable. Since catalog 10
   * (2.5b) it changes nothing; it stays accepted until the plugins repository's isolated tests
   * stop passing it.
   */
  pushProviderFixture?: true;
  /**
   * Its declared HTTP routes (`permissions.http`, unary) run isolated through the kernel's
   * `http.route` path (plan task 3.2a) before the catalog marks HTTP isolatable (3.3a, after the
   * plugin evidence and 3.2b's declared rate limits). Tests only; nothing in production sets it.
   */
  httpRoutesFixture?: true;
  /**
   * Runs a `connector@1` provider isolated before the catalog marks the point isolatable (plan task
   * 3.2d): the adapter is exercised in tests only; real deployments keep connectors in process.
   */
  connectorFixture?: true;
  /**
   * `web-fetch@1` runs isolated through its codec (plan task 3.2e: a leased fetch, its result
   * sink and its request bound) before the catalog marks the point isolatable (3.3a, after the
   * plugin evidence). Tests only; nothing in production sets it.
   */
  webFetchFixture?: true;
  /**
   * Its UI embeds (`ui` entries of kind `embed`, `permissions.ui.embeds`) are admitted beside an
   * isolated server before the catalog marks embeds isolatable (plan task 3.3a, after the plugin
   * evidence of P3.2). The embed routes stay `permissions.http` routes, so a plugin with embed
   * routes also needs `httpRoutesFixture`. The kernel resolves an embed ticket before a route
   * reaches the child; the child gets only the verified caller. Tests only; nothing in production
   * sets it.
   */
  embedsFixture?: true;
}

/** One entry of the isolation test seam's `net.hosts` (see {@link KernelIsolationTestSeams}). */
export type TestResolutionTarget =
  | readonly string[]
  | { readonly address: string; readonly port: number };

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
      /**
       * `hostname` -> its addresses, for every port of that hostname; or `hostname:port` -> one
       * `{ address, port }`, for that origin only: the connection goes to the fake's address and
       * (random) port while the URL, the Host header and TLS SNI keep the reviewed origin.
       */
      readonly hosts: Readonly<Record<string, TestResolutionTarget>>;
      readonly ca?: string;
    };
  };
};

/** Refuses {@link KERNEL_FIXTURE_TRUST} and {@link KERNEL_ISOLATION_TEST_SEAMS} together. */
export function assertTestSwitchesExclusive(
  options: KernelFixtureTrust & KernelIsolationTestSeams,
): void {
  if (options[KERNEL_FIXTURE_TRUST] !== undefined && options[KERNEL_ISOLATION_TEST_SEAMS]) {
    throw new Error("Fixture trust and the isolation test seams cannot be combined");
  }
}

export type KernelFixtureTrust = {
  readonly [KERNEL_FIXTURE_TRUST]?:
    | true
    | {
        config: true;
        installDigests: readonly string[];
      };
};

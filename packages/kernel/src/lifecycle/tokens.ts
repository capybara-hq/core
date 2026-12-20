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
  /** No-op since catalog 15. Kept for existing isolation harness callers. */
  objectStoreFixture?: true;
  /** Device-provider registration remains restricted to isolated test fixtures. */
  deviceProviderFixture?: true;
  /**
   * Test-only admission of `permissions.deviceAccess` before the 5.3a marking (5.1e wiring): the
   * revision's server runs isolated, and its `ctx.deviceAccess` refuses every call without sending
   * a frame until the brokered methods land. `permissions.deviceaccess.host:*` still forces the
   * device realm.
   */
  deviceAccessFixture?: true;
  /** Test-only admission before conversation-target@1 has catalog evidence. */
  conversationTargetFixture?: true;
  /** Test-only admission pending channel isolation evidence. */
  channelFixture?: true;
  /**
   * Test-only admission of `model-provider@2` before the 4.4a marking: the execution decision
   * drops the point's provider forcing key, so the revision may be placed isolated. It names no
   * archive: the isolated binding takes its identity from the reviewed revision (plugin, version
   * and the archive sha512 its grant is bound to), never from the seam.
   */
  modelProviderFixture?: true;
  /** No-op since catalog 12. Kept for existing isolation harness callers. */
  httpRoutesFixture?: true;
  /** No-op since catalog 12. Kept for existing isolation harness callers. */
  connectorFixture?: true;
  /** No-op since catalog 12. Kept for existing isolation harness callers. */
  webFetchFixture?: true;
  /** No-op since catalog 12. Kept for existing isolation harness callers. */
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
    /**
     * The isolation-load driver's member of a model stream outside a real run (its fairness
     * principal). Read only for a plugin whose admission carries `modelProviderFixture`, and only
     * on a `stream` call without a run claim (`testModelLoadMemberFor`).
     */
    readonly readModelLoadMember?: () => Readonly<{ orgId: string; accountId: string }> | undefined;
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

/** Testing only, not forwarded by kernel.ts. Use fixture credentials only, never real tokens. */
export const KERNEL_CHANNEL_FIXTURE = Symbol("KERNEL_CHANNEL_FIXTURE");

/** Testing only. Not forwarded by kernel.ts. Use only fake credentials in disposable databases. */
export const KERNEL_SOURCE_FIXTURE_GRANT = Symbol("KERNEL_SOURCE_FIXTURE_GRANT");
/** Replica harness only. No config, environment or manifest representation. */
export const KERNEL_KV_WRITE_FIXTURE = Symbol("KERNEL_KV_WRITE_FIXTURE");
export type KernelFixtureTrust = {
  readonly [KERNEL_KV_WRITE_FIXTURE]?: (plugin: string, key: string) => Promise<void> | undefined;
  readonly [KERNEL_SOURCE_FIXTURE_GRANT]?: {
    readonly plugin: string;
    readonly version: string;
    readonly entryUrl: string;
    readonly setup: unknown;
    readonly expectedKeys: readonly string[];
  };
  readonly [KERNEL_CHANNEL_FIXTURE]?: {
    readonly plugin: "slack" | "telegram" | "lark";
    readonly point: "channel@1";
    readonly version: string;
    readonly entryUrl: string;
    readonly setup: unknown;
    readonly origin: string;
  };
  readonly [KERNEL_FIXTURE_TRUST]?:
    | true
    | {
        config: true;
        installDigests: readonly string[];
      };
};

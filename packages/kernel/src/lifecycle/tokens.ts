/** Injection tokens of the kernel application (`KernelModule`) itself. */

/** The `KernelAppOptions` the application was built with. */
export const KERNEL_APP_OPTIONS = Symbol("KERNEL_APP_OPTIONS");

/** Internal switch for vetted repository test fixtures. It has no config or CLI representation. */
export const KERNEL_FIXTURE_TRUST = Symbol("KERNEL_FIXTURE_TRUST");
export type KernelFixtureTrust = {
  readonly [KERNEL_FIXTURE_TRUST]?:
    | true
    | {
        config: true;
        installDigests: readonly string[];
      };
};

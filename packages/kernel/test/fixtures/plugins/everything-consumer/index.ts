import { defineExtension, type ExtensionContext } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** Records the context of each setup. */
export interface ConsumerProbe {
  setups: number;
  ctxs: ExtensionContext[];
}

export const consumerProbe = (): ConsumerProbe => {
  const g = globalThis as { __everythingConsumer?: ConsumerProbe };
  g.__everythingConsumer ??= { setups: 0, ctxs: [] };
  return g.__everythingConsumer;
};

/** optional counter@1（everything 提供）：提供方实例变了，本插件在本副本重新加载。 */
export default defineExtension(
  withFixturePurposes({
    name: "everything-consumer",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    optional: ["counter@1"],
    setup(ctx: ExtensionContext) {
      const probe = consumerProbe();
      probe.setups += 1;
      probe.ctxs.push(ctx);
    },
  }),
);

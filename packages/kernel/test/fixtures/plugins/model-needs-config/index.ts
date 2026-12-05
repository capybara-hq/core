import {
  defineExtension,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  platformOnly,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/** Required platform-only config: without `apiKey` the extension is pending configuration. */
const Config = z.object({ apiKey: platformOnly(z.string().min(1)) });

/**
 * A model provider that needs configuration before it loads (the readiness tests: a provider
 * pending configuration does not make the org ready). `listModels` throws a plain error (the
 * vendor is down): configured and on, it still gives the org no model (`no_models`, `unknown`).
 */
export default defineExtension(
  withFixturePurposes({
    name: "model-needs-config",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [MODEL_PROVIDER_EXTENSION_POINT_V2],
    config: { deployment: Config },
    setup(ctx) {
      Config.parse(ctx.config ?? {});
      ctx.provide(MODEL_PROVIDER_EXTENSION_POINT_V2, {
        async listModels() {
          throw new Error("the vendor is down");
        },
        // biome-ignore lint/correctness/useYield: the vendor is down, it never yields
        async *stream() {
          throw new Error("the vendor is down");
        },
      });
    },
  }),
);

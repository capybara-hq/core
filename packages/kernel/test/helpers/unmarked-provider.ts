import { PROVIDER_CONTRACTS } from "@capybara-hq/plugin-sdk";
import { beforeAll } from "vitest";

// Synthetic majors exercise forcing even when every shipped provider has been marked.
export function unmarkedProviders() {
  beforeAll(() => {
    const points = ["model-provider@999", "model-provider@998"];
    for (const point of points) {
      if (Object.hasOwn(PROVIDER_CONTRACTS, point))
        throw new Error("Expected a synthetic provider contract");
      Object.assign(PROVIDER_CONTRACTS, {
        [point]: { forcingKey: `execution.provider.unsupported:${point}` },
      });
    }
    return () => {
      for (const point of points) Reflect.deleteProperty(PROVIDER_CONTRACTS, point);
    };
  });
}

import { defineExtension, type UsageCounterProvider } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

const config = z.object({
  count: z
    .number()
    .int()
    .min(0)
    .max(1000)
    .default(1)
    .meta({
      purpose: {
        en: "Choose the example count for this organization's report.",
        zh: "为当前组织的报告设置示例计数。",
      },
    }),
  mode: z
    .enum([
      "ok",
      "empty",
      "conflict",
      "timeout",
      "oversized",
      "unconfigured",
      "wrong-day",
      "wrong-unit",
      "unit-conflict",
    ])
    .default("ok")
    .meta({
      purpose: { en: "Choose the reporting scenario to simulate.", zh: "选择要模拟的报告场景。" },
    }),
});

export default defineExtension({
  name: "isolation-load-counter",
  sdk: "^0.1.0-rc.0",
  version: "0.1.0",
  provides: [
    {
      value: "counter@1",
      purpose: {
        en: "Report the example count for the organization requested by the kernel.",
        zh: "为内核请求的组织报告示例计数。",
      },
    },
  ],
  config: { deployment: config },
  setup(ctx) {
    ctx.provide("counter@1", {
      configured(value) {
        return config.parse(value).mode !== "unconfigured";
      },
      async readUsageCounters(args) {
        const { count, mode } = config.parse(args.config);
        if (mode === "timeout") {
          args.signal.throwIfAborted();
          await new Promise<void>((resolve) =>
            args.signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          args.signal.throwIfAborted();
        }
        if (mode === "empty") return [];
        const day = args.days[0];
        if (!day) throw new Error("No reporting period");
        const observation = {
          day: day.day,
          metric: "messages",
          unit: "count",
          count,
          observedAt: day.from,
        };
        if (mode === "unconfigured") throw new Error("Unconfigured source was called");
        if (mode === "wrong-day") return [{ ...observation, day: "2000-01-01" }];
        if (mode === "wrong-unit") return [{ ...observation, unit: "Unexpected unit" }];
        if (mode === "unit-conflict") return [observation, { ...observation, unit: "files" }];
        if (mode === "oversized") return Array.from({ length: 129 }, () => observation);
        const later = {
          ...observation,
          count: count + 1,
          observedAt: new Date(Date.parse(day.from) + 1000).toISOString(),
        };
        return mode === "conflict"
          ? [observation, { ...observation, count: count + 1 }, later]
          : [observation, observation, later];
      },
    } satisfies UsageCounterProvider & { configured(value: unknown): boolean });
  },
});

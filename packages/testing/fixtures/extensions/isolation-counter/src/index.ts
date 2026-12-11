import { type CounterProvider, defineExtension } from "@capybara-hq/plugin-sdk";

/**
 * Fixture of `@capybara-hq/testing/isolation`: the smallest `counter@1` provider, an isolatable
 * point since catalog 11. `readUsageCounters` answers one observation for the first requested day:
 * metric `process-<pid>` (the process that answered, so a test can tell the sandboxed child from
 * the kernel process), unit `count`, count 1, observed at the day's start. `configured` is always
 * true. No config, no permissions, no other method (an isolated counter may offer none).
 */
export default defineExtension({
  name: "isolation-counter",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [
    {
      value: "counter@1",
      purpose: {
        en: "Report one fixture count so the isolated harness has a counter to read.",
        zh: "报告一个测试计数，使隔离测试工具有一个可读取的计数器。",
      },
    },
  ],
  setup(ctx) {
    const counter: CounterProvider = {
      configured: () => true,
      async readUsageCounters({ days }) {
        const [day] = days;
        if (!day) return [];
        return [
          {
            day: day.day,
            metric: `process-${process.pid}`,
            unit: "count",
            count: 1,
            observedAt: day.from,
          },
        ];
      },
    };
    ctx.provide("counter@1", counter);
  },
});

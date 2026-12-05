import { defineExtension, type ExtensionContext } from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";

/** 测试用：在 setup 内尝试各种注册，把抛出的错误经 counter@1 交给测试；ctx 存到 globalThis 以便测试 setup 之后再注册。 */
export default defineExtension(
  withFixturePurposes({
    name: "tools-probe",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: ["counter@1"],
    // bad name / empty are refused by the spec check, so they need no declaration; late registers
    // after setup (refused once the registry is sealed)
    permissions: { tools: ["echo", "second"] },
    setup(ctx: ExtensionContext) {
      (globalThis as { __probeCtx?: ExtensionContext }).__probeCtx = ctx;
      const spec = (name: string, description = "Probe tool.") => ({
        name,
        description,
        inputSchema: { type: "object" },
      });
      const handler = async () => ({ content: [{ type: "text" as const, text: "ok" }] });
      const errors: string[] = [];
      const attempt = (fn: () => void) => {
        try {
          fn();
          errors.push("");
        } catch (e) {
          errors.push((e as Error).message);
        }
      };
      attempt(() => ctx.tools.register(spec("echo"), handler));
      attempt(() => ctx.tools.register(spec("echo"), handler)); // a duplicate
      attempt(() => ctx.tools.register(spec("bad name"), handler)); // an invalid name
      attempt(() => ctx.tools.register(spec("empty", " "), handler)); // an empty description
      attempt(() => ctx.tools.register(spec("second"), handler));
      // display-only presentation is validated too: a key argument that is not an input property
      attempt(() => ctx.tools.register({ ...spec("echo"), keyArgs: ["missing"] }, handler));
      ctx.provide("counter@1", { errors });
    },
  }),
);

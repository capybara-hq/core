import {
  defineExtension,
  type ExtensionContext,
  platformOnly,
  secret,
} from "@capybara-hq/plugin-sdk";
import { withFixturePurposes } from "@capybara-hq/testing/fixture-purposes";
import { z } from "zod";

/** 测试观察点（同进程读）：setup 次数与最近一次的 ctx。 */
export interface DeploycfgProbe {
  setups: number;
  ctx?: ExtensionContext;
}

export const deploycfgProbe = (): DeploycfgProbe => {
  const g = globalThis as { __deploycfg?: DeploycfgProbe };
  g.__deploycfg ??= { setups: 0 };
  return g.__deploycfg;
};

/** Platform-only as a whole: a required field left empty keeps the extension pending. */
export const DeploycfgSchema = platformOnly(
  z.object({
    /** Required: the extension waits for config while it is unset. */
    endpoint: z.string().min(1),
    region: z.string().default("us"),
    greeting: z.string().default("hi").meta({ hot: true }),
    poolSize: z.number().int().positive().default(1),
    token: secret(z.string()).optional(),
    limits: z
      .object({ burst: z.number().int().default(5).meta({ hot: true }) })
      .default({ burst: 5 }),
    mode: z.string().default("auto"),
    tags: z.array(z.string()).default([]),
    headers: z.record(z.string(), z.string()).default({}),
    /** When true, setup throws (tests a failed reload after a non-hot change). */
    failSetup: z.boolean().default(false),
  }),
);

/**
 * 部署级配置的测试插件（T15）：`greeting`、`limits.burst` 是 hot 字段（就地替换，`ctx.config` 读到新值），
 * 其余改动重新加载实例。路由 `GET /state` 报告本副本的 setup 次数与此刻 `ctx.config`（密钥只报是否已设置）。
 */
export default defineExtension(
  withFixturePurposes({
    name: "deploycfg",
    version: "0.1.0",
    sdk: "^0.1.0-rc.0",
    provides: [],
    permissions: { http: [{ method: "GET", path: "/state", access: "public" }] },
    config: { deployment: DeploycfgSchema },
    setup(ctx) {
      if ((ctx.config as { failSetup?: boolean }).failSetup) throw new Error("failSetup is set");
      const probe = deploycfgProbe();
      probe.setups += 1;
      probe.ctx = ctx;
      const setupsAtLoad = probe.setups;
      // the secret is only for the redaction test: its value must be redacted in the log
      ctx.log.info("deploycfg setup", { token: (ctx.config as { token?: string }).token });
      ctx.http.registerRouter({
        "GET /state": async () => {
          const { token, ...rest } = ctx.config as z.infer<typeof DeploycfgSchema>;
          return Response.json({
            setups: probe.setups,
            generation: setupsAtLoad,
            config: rest,
            tokenSet: token !== undefined,
          });
        },
      });
    },
  }),
);

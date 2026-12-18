import { Module } from "@nestjs/common";
import type { KernelConfig } from "../../config/schema.js";
import {
  ReloginResidual,
  type ReloginResidualOptions,
  type ReloginResidualReport,
} from "../../erasure/relogin-residual.js";
import type { KernelLogger } from "../../log.js";
import { openKernelCli } from "./kernel-cli.module.js";

@Module({ providers: [ReloginResidual] })
class ReloginResidualModule {}

/** `capybara relogin residual`: a PostgreSQL-only context over `config`. */
export async function reconcileReloginResidual(
  config: KernelConfig,
  opts: { logger: KernelLogger } & ReloginResidualOptions,
): Promise<ReloginResidualReport> {
  const app = await openKernelCli(config, {
    logger: opts.logger,
    modules: [ReloginResidualModule],
    redis: false,
  });
  try {
    return await app.get(ReloginResidual).run(opts);
  } finally {
    await app.close().catch(() => {});
  }
}

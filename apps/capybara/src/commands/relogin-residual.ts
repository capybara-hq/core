import {
  KernelConfigSchema,
  type KernelLogger,
  loadConfig,
  prepareKernelDatabase,
  reconcileReloginResidual,
  secretValues,
} from "@capybara-hq/kernel";

/** The output streams of `relogin residual` (replaceable in tests). */
export interface ReloginResidualIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

/**
 * `capybara relogin residual [--apply --reason <text>]`: lists the terminal device replacement
 * decisions whose personal device is gone (they block every account erasure of the deployment).
 * A dry run by default; `--apply` erases only the rows still unattributable under their locks and
 * writes an audit event with the reason. PostgreSQL only. Exit code 0 on success, 1 on failure.
 */
export async function runReloginResidual(
  opts: { apply: boolean; reason?: string },
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  io: ReloginResidualIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  try {
    const config = await loadConfig(env);
    log.addSecrets(secretValues(KernelConfigSchema, config));
    log.setLevel(config.log.level);
    await prepareKernelDatabase(config.db);
    const r = await reconcileReloginResidual(config, {
      logger: log,
      apply: opts.apply,
      ...(opts.reason !== undefined && { reason: opts.reason }),
    });
    if (opts.apply) {
      io.stdout.write(
        `erased ${r.erased} unattributable device replacement decision(s); ` +
          `${r.conflicts} conflict(s) left for review, ${r.attributable} skipped (attributable ` +
          `under lock), ${r.gone} already gone\n`,
      );
      return 0;
    }
    for (const row of r.rows)
      io.stdout.write(
        `${row.orgId}\t${row.deviceId}\t${row.outcome}${row.conflict ? "\tconflict, left for review" : ""}\n`,
      );
    io.stdout.write(
      `${r.found} unattributable device replacement decision(s); dry run, nothing changed ` +
        "(--apply --reason <text> erases them)\n",
    );
    return 0;
  } catch (e) {
    io.stderr.write(
      `capybara: relogin residual failed: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return 1;
  }
}

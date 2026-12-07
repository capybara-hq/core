import { checkConfig } from "@capybara-hq/kernel";

/** The output streams of `config check` (replaceable in tests). */
export interface ConfigIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

/**
 * `capybara config check` (#1466): loads the kernel config the way `start` does (the config source
 * the environment selects, file or Nacos, with the environment overrides) and reports what the
 * kernel would do with it, without connecting to the database or Redis. Exit code 0 when the
 * config is clean; 1 when it is invalid (the kernel would refuse to start) or when a field's
 * invalid value fell back to its preset or default (the kernel starts, but not with what was
 * written), one dotted path per line.
 */
export async function runConfigCheck(
  env: NodeJS.ProcessEnv,
  io: ConfigIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  let result: Awaited<ReturnType<typeof checkConfig>>;
  try {
    result = await checkConfig(env);
  } catch (e) {
    io.stderr.write(
      `capybara: config is invalid, the kernel would not start: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    return 1;
  }
  if (result.fallbacks.length === 0) {
    io.stdout.write(`config (${result.source}) is valid\n`);
    return 0;
  }
  io.stdout.write(
    `config (${result.source}) has ${result.fallbacks.length} invalid value(s) that fell back to ` +
      "the preset or default (an unknown capacity key is ignored); fix them in the config:\n" +
      result.fallbacks.map((k) => `  ${k}\n`).join(""),
  );
  return 1;
}

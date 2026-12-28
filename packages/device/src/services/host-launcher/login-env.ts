import { execFile } from "node:child_process";

/** How long the login shell gets to print its environment. */
export const LOGIN_ENV_TIMEOUT_MS = 10_000;

/** Printed by the login shell right before `env -0`: what a profile prints before it is skipped. */
const ENV_MARKER = "\0capybara-device-login-env\0";

/**
 * Parses `env -0` output (NUL-separated `NAME=value` entries) after {@link ENV_MARKER} when it is
 * there, so text a shell profile prints is never read as a variable.
 */
export function parseEnvZero(out: string): Record<string, string> {
  const env: Record<string, string> = {};
  const at = out.lastIndexOf(ENV_MARKER);
  const body = at === -1 ? out : out.slice(at + ENV_MARKER.length);
  for (const entry of body.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

function capture(shell: string, timeoutMs = LOGIN_ENV_TIMEOUT_MS): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    execFile(
      shell,
      ["-l", "-c", "printf '\\0capybara-device-login-env\\0'; env -0"],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" },
      (error, stdout) => {
        if (error) {
          reject(
            new Error(
              `Cannot read the login environment from ${shell} -l (${error.code ?? error.signal ?? "failed"}); check that the login shell starts`,
            ),
          );
          return;
        }
        resolve(parseEnvZero(stdout));
      },
    );
  });
}

/**
 * The owner's login environment, captured once per process from `$SHELL -l -c 'env -0'` and
 * cached (a failed capture is retried at the next launch). The values are never logged: an error
 * names only the shell and why it failed.
 */
export function loginEnvironment(
  o: { shell?: string; timeoutMs?: number } = {},
): () => Promise<Record<string, string>> {
  let cached: Promise<Record<string, string>> | undefined;
  return () => {
    cached ??= capture(o.shell ?? process.env.SHELL ?? "/bin/zsh", o.timeoutMs).catch(
      (error: unknown) => {
        cached = undefined;
        throw error;
      },
    );
    return cached;
  };
}

import { execFile, spawn } from "node:child_process";
import type { ServiceLaunch, ServiceLauncher, ServiceProcess } from "./supervisor.js";

/** The service output kept for a failed start's error message. */
const OUTPUT_TAIL = 4096;

/** How long the login shell gets to print its environment. */
export const LOGIN_ENV_TIMEOUT_MS = 10_000;

/** The network key of every host service: it runs with the machine's own network. */
export const HOST_NETWORK_KEY = "host";

export interface HostServiceLauncherOptions {
  /** The owner's login environment ({@link loginEnvironment}); values are never logged. */
  loginEnv: () => Promise<Record<string, string>>;
}

/**
 * The host service launcher (local agents spec, Part 1): a host service is a plain child process
 * of this program, `node <entry>` as the machine's user, outside the device sandbox: no grant, no
 * roots, the machine's network. Its environment is the owner's login environment (so the agents'
 * CLIs on the login PATH and the real HOME are found) plus what the supervisor sets
 * (`CAPYBARA_SERVICE_SOCKET`, the state, install and workspace directories, the spec's env), and
 * its working directory is its state directory. Only the supervisor calls it, and only for a spec
 * whose files the owner allowed (`HostConsentStore`). It runs in its own process group, which
 * `stop` ends as a whole (what the service started goes with it).
 */
export function hostServiceLauncher(o: HostServiceLauncherOptions): ServiceLauncher {
  return {
    async networkKey() {
      return HOST_NETWORK_KEY;
    },
    async launch(req: ServiceLaunch, signal: AbortSignal): Promise<ServiceProcess> {
      signal.throwIfAborted();
      const login = await o.loginEnv();
      signal.throwIfAborted();
      const [command, ...args] = req.argv;
      if (command === undefined) throw new Error(`The host service ${req.name} has no command`);
      const child = spawn(command, args, {
        cwd: req.cwd,
        env: { ...login, ...req.env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      let tail = "";
      const keep = (chunk: Buffer) => {
        tail = (tail + chunk.toString("utf8")).slice(-OUTPUT_TAIL);
      };
      child.stdout?.on("data", keep);
      child.stderr?.on("data", keep);
      const exited = new Promise<{ code: number | null }>((resolve) => {
        child.once("exit", (code) => resolve({ code }));
        // a spawn that failed (a missing runtime) emits error and no exit
        child.once("error", (error) => {
          keep(Buffer.from(String(error.message)));
          resolve({ code: null });
        });
      });
      let gone = false;
      void exited.then(() => {
        gone = true;
      });
      const kill = (sig: NodeJS.Signals) => {
        if (gone || child.pid === undefined) return;
        try {
          // the whole process group: what the service started ends with it
          process.kill(-child.pid, sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // already gone
          }
        }
      };
      return {
        exited,
        async stop(graceMs) {
          kill("SIGTERM");
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            exited,
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                kill("SIGKILL");
                resolve();
              }, graceMs);
            }),
          ]);
          clearTimeout(timer);
          await exited;
        },
        output: () => tail,
      };
    },
  };
}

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

import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";

/**
 * How the trusted Python helpers run (the output spool, recovered-output finalization). Each helper
 * is a fixed inline source of the verified program run as `python3 -I -c <source> [args]` by the
 * host interpreter ({@link hostHelperLauncher}).
 */
export interface HelperLauncher {
  readonly kind: "host" | "container";
  /**
   * Starts a helper that lives while its stdin is open. `paths` are the host paths it works on.
   * `kill()` on the returned child ends the helper for good.
   */
  spawn(
    source: string,
    args: readonly string[],
    paths: readonly string[],
  ): ChildProcessWithoutNullStreams;
  /** Runs a helper to completion with `input` on its stdin. */
  run(
    source: string,
    args: readonly string[],
    paths: readonly string[],
    input: string,
    maxBuffer: number,
  ): { status: number | null; stdout: string; error?: Error | undefined };
}

/** The host interpreter by absolute path (OS mode; never looked up on PATH). */
export function hostHelperLauncher(pythonPath: string): HelperLauncher {
  return {
    kind: "host",
    spawn: (source, args) =>
      spawn(pythonPath, ["-I", "-c", source, ...args], { stdio: ["pipe", "pipe", "pipe"] }),
    run: (source, args, _paths, input, maxBuffer) => {
      const r = spawnSync(pythonPath, ["-I", "-c", source, ...args], {
        input,
        encoding: "utf8",
        maxBuffer,
      });
      return { status: r.status, stdout: r.stdout ?? "", error: r.error };
    },
  };
}

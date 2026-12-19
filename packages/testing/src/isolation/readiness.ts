import { chmod, writeFile } from "node:fs/promises";

/**
 * Readiness of the containers the harness waits on (#2245, the load2 HAProxy failure): a wait
 * ends as soon as the container has exited, with its exit code and its last log lines, instead
 * of waiting out its timeout; and the files handed to a container that runs as another user are
 * made readable explicitly, whatever the caller's umask.
 */

export interface ContainerState {
  running: boolean;
  exitCode: number | null;
  status: string;
}

/** How many log lines a failed wait reports. */
export const READINESS_LOG_LINES = 20;

/** The last `lines` lines of a container's output. */
export function lastLines(text: string, lines = READINESS_LOG_LINES): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

/**
 * The text of a non-TTY container log stream: each frame is an 8-byte header (stream, 3 zero
 * bytes, a big-endian length) and its bytes. A buffer that is not framed is returned as text.
 */
export function demuxDockerLogs(raw: Buffer): string {
  const parts: Buffer[] = [];
  let at = 0;
  while (at + 8 <= raw.length) {
    const stream = raw[at];
    if ((stream !== 0 && stream !== 1 && stream !== 2) || raw.readUIntBE(at + 1, 3) !== 0)
      return raw.toString("utf8");
    const size = raw.readUInt32BE(at + 4);
    parts.push(raw.subarray(at + 8, at + 8 + size));
    at += 8 + size;
  }
  return at === raw.length ? Buffer.concat(parts).toString("utf8") : raw.toString("utf8");
}

/**
 * The readable text of a log answer already decoded as UTF-8 (the Engine socket client keeps
 * bodies as text): the frame headers' control bytes and undecodable bytes are dropped, so a
 * header's printable length byte may remain. Diagnostics only.
 */
export function logText(body: string): string {
  return Array.from(body)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0xfffd);
    })
    .join("");
}

/**
 * Waits until `ready` answers true. Between polls it reads the container's state: once the
 * container is no longer running it fails at once with the exit code and the last log lines; a
 * timeout fails the same way.
 */
export async function waitUntilReady(opts: {
  what: string;
  ready: () => Promise<boolean>;
  state: () => Promise<ContainerState>;
  logs: () => Promise<string>;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  const tail = async () => lastLines(await opts.logs().catch((e: unknown) => `(no logs: ${e})`));
  for (;;) {
    if (await opts.ready()) return;
    const state = await opts.state();
    if (!state.running)
      throw new Error(
        `${opts.what} exited before it was ready (exit code ${state.exitCode ?? "unknown"}, ${state.status}); last log lines:\n${await tail()}`,
      );
    if (Date.now() > deadline)
      throw new Error(
        `${opts.what} was not ready within ${timeoutMs} ms; last log lines:\n${await tail()}`,
      );
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs ?? 100));
  }
}

/** The state of a container from the Engine's inspect answer. */
export function containerState(inspect: {
  State?: { Running?: boolean; ExitCode?: number; Status?: string };
}): ContainerState {
  return {
    running: inspect.State?.Running === true,
    exitCode: typeof inspect.State?.ExitCode === "number" ? inspect.State.ExitCode : null,
    status: inspect.State?.Status ?? "unknown",
  };
}

/** Writes a file a container user may read (0644), not left to the caller's umask. */
export async function writeReadableFile(path: string, content: string): Promise<void> {
  await writeFile(path, content, { mode: 0o644 });
  // writeFile's mode is masked by the umask: set it explicitly
  await chmod(path, 0o644);
}

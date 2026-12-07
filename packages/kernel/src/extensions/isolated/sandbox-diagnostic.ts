import type { Readable } from "node:stream";

const count = "(?:[0-9]{1,20}|max|unlimited|absent|invalid)";
const hex = "(?:[0-9a-f]{1,16}|absent|invalid)";
const mode = "(?:ro|not-ro|absent)";
const bool = "(?:true|false)";
const pair = `(?:absent|${count}/${count})`;
const observations = {
  user_namespace: new RegExp(`^pid=\\d{1,10} uid=\\d{1,10} remapped=${bool}$`),
  capabilities: new RegExp(`^CapEff=${hex} CapBnd=${hex}$`),
  no_new_privs_seccomp: new RegExp(`^NoNewPrivs=${hex} Seccomp=${hex}$`),
  network: /^external addresses=\d{1,10}$/,
  read_only_mounts: new RegExp(`^(?:/=${mode} /app/extension=${mode}|malformed mountinfo)$`),
  tmp_mount: new RegExp(
    `^noexec=${bool} nosuid=${bool} nodev=${bool} tmpfs=${bool} bytes=${count}$`,
  ),
  memory_limit: new RegExp(`^memory\\.max=${count} memory\\.swap\\.max=${count}$`),
  process_limit: new RegExp(`^pids\\.max=${count}$`),
  cpu_limit: new RegExp(`^cpu\\.max=${count} ${count}$`),
  open_files: new RegExp(`^nofile=${pair}$`),
  core_size: new RegExp(`^core=${pair}$`),
  startup_check: /^unavailable$/,
} as const;

type Check = keyof typeof observations;
export type SandboxCheck = { name: Check; observed: string };
const readFailure = /^read failed: (?:ENOENT|EACCES|EPERM|EIO|unavailable)$/;

/** PID 1 writes one line before launching the worker. Reject any other stderr format. */
export function readSandboxCheck(stream: Readable): () => SandboxCheck | undefined {
  const maxBytes = 384;
  let bytes = Buffer.alloc(0);
  let discarded = false;
  stream.on("data", (chunk: Buffer) => {
    if (discarded) return;
    if (bytes.length + chunk.length > maxBytes) {
      bytes = Buffer.alloc(0);
      discarded = true;
      return;
    }
    bytes = Buffer.concat([bytes, chunk]);
  });
  stream.on("error", () => {});
  return () => {
    const match =
      /^The extension sandbox failed its mandatory Linux isolation check: ([a-z_]+) \(([^()\r\n]{1,240})\)\.\n?$/.exec(
        bytes.toString("utf8"),
      );
    if (!match?.[1] || !match[2] || !Object.hasOwn(observations, match[1])) return undefined;
    const name = match[1] as Check;
    const observed = match[2];
    if (!(observations[name].test(observed) || readFailure.test(observed))) return undefined;
    return { name, observed };
  };
}

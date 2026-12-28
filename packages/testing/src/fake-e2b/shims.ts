import { spawnSync } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import type { FakeE2BCall, FakeE2BMatch, FakeE2BSandbox, FakeE2BState, Proc } from "./types.js";

export const ROOT_DIRS = ["/workspace", "/skills", "/tmp", "/opt/capybara"];
const PATH_RE = /(^|[\s'"=:>(])(\/workspace|\/skills|\/tmp|\/opt\/capybara)(?=\/|$|[\s'";)|&])/g;

const RUNUSER_SHIM = `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -u|-g) shift 2 ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
exec "$@"
`;

const SETSID_SHIM = `#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in
    -w|-f|-c|--wait|--fork|--ctty) shift ;;
    *) break ;;
  esac
done
exec "$@"
`;

/**
 * `timeout` shim (command wrapper runs `timeout -s KILL <seconds> cmd...`): delegates to
 * `gtimeout` / `timeout` on PATH (skipping this shim directory) when available; otherwise falls
 * back to a small perl implementation that creates a process group and SIGKILLs the whole group
 * on timeout, or returns the command's exit status. Supports `[-s signal] seconds cmd...`.
 */
const TIMEOUT_SHIM = `#!/bin/sh
self=$(cd "$(dirname "$0")" && pwd)
IFS=:
for d in $PATH; do
  [ "$d" = "$self" ] && continue
  for n in gtimeout timeout; do
    if [ -x "$d/$n" ]; then unset IFS; exec "$d/$n" "$@"; fi
  done
done
unset IFS
[ "$1" = "-s" ] && shift 2
exec perl -e 'my $s = shift; setpgrp(0, 0); my $p = fork(); die "fork failed" unless defined $p;
if ($p == 0) { exec { $ARGV[0] } @ARGV; exit 127 }
$SIG{ALRM} = sub { kill "KILL", -$$ }; alarm $s; waitpid($p, 0); my $st = $?; alarm 0;
exit(($st & 127) ? 128 + ($st & 127) : $st >> 8);' "$@"
`;

export async function installShims(base: string): Promise<string> {
  const shims = join(base, "bin");
  await mkdir(shims, { recursive: true });
  await writeFile(join(shims, "runuser"), RUNUSER_SHIM);
  await writeFile(join(shims, "setsid"), SETSID_SHIM);
  await writeFile(join(shims, "timeout"), TIMEOUT_SHIM);
  await chmod(join(shims, "timeout"), 0o755);
  await chmod(join(shims, "runuser"), 0o755);
  await chmod(join(shims, "setsid"), 0o755);
  return shims;
}

export function mapPath(root: string, s: string): string {
  return s.replace(PATH_RE, (_m, pre, dir) => `${pre}${root}${dir}`);
}

export function envelope(flags: number, msg: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(msg), "utf8");
  const head = Buffer.alloc(5);
  head.writeUInt8(flags, 0);
  head.writeUInt32BE(json.byteLength, 1);
  return Buffer.concat([head, json]);
}

export async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

export function sendJson(
  res: ServerResponse,
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
): void {
  if (body === undefined) {
    res.writeHead(status, headers).end();
    return;
  }
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify(body));
}

export function userOf(req: IncomingMessage): string | undefined {
  const a = req.headers.authorization;
  if (!a?.startsWith("Basic ")) return undefined;
  return Buffer.from(a.slice(6), "base64").toString("utf8").replace(/:.*$/, "");
}

export function matchesCall(m: FakeE2BMatch, call: FakeE2BCall): boolean {
  return (
    (m.method === undefined || m.method === call.method) &&
    m.path.test(call.path) &&
    (m.when === undefined || m.when(call))
  );
}

/** Direct child PIDs (`timeout` starts its own process group, so killing the parent group misses it). */
export function childrenOf(pid: number): number[] {
  return (spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).stdout ?? "")
    .split("\n")
    .filter((l) => l !== "")
    .map(Number);
}

/** Kills a process group, its direct children's groups, and any previously recorded child groups. */
export function killGroup(p: Proc): void {
  for (const g of [...p.groups, ...childrenOf(p.pid), p.pid]) {
    try {
      process.kill(-g, "SIGKILL");
    } catch {
      // already exited
    }
  }
}

export function tokenOf(state: FakeE2BState, s: FakeE2BSandbox): string | null {
  return state.withhold ? null : s.envdAccessToken;
}

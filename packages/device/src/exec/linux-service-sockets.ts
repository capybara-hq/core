/**
 * The host sockets a device service never reaches on Linux (controller's decision on Task 5). A
 * service listens on its own unix socket in its state directory, so the runtime's seccomp filter,
 * which refuses every AF_UNIX socket, is off for it. A socket on a read-only mount can still be
 * connected to, so at each service launch every pathname socket the host has bound (enumerated
 * from `/proc/net/unix`) is masked (`denyRead`: a file becomes /dev/null, a directory an empty one),
 * except the service's own, together with places known to hold sockets that hand out authority:
 *
 * - the container engines (`/var/run/docker.sock`, `/run/docker.sock`, `/run/containerd`,
 *   `/run/podman`, snapd; in the home `~/.docker/desktop`, `~/.docker/run`, `~/.colima`, `~/.lima`,
 *   `~/.rd`), the 1Password agent (`~/.1password/agent.sock`);
 * - the system bus (`/run/dbus`, `/var/run/dbus`) and X11 (`/tmp/.X11-unix`);
 * - the user's runtime directory (`/run/user/<uid>`, `$XDG_RUNTIME_DIR`) and the ssh agent's
 *   directory (`$SSH_AUTH_SOCK`).
 *
 * A directory that holds three or more of the enumerated sockets is masked whole (never `/`, `/tmp`,
 * `/run`, `/var/run`, the home, or a directory holding the service's own places). An agent's command
 * keeps unix sockets closed (seccomp). Abstract sockets are per network namespace, and the
 * connection's namespace is not the host's.
 *
 * The remaining window: a socket the host binds after the service started, in a place not listed
 * above, is reachable by that service until it is launched again.
 */

import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";

const FIXED = [
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/run/containerd",
  "/run/podman",
  "/run/snapd.socket",
  "/run/snapd-snap.socket",
  "/run/dbus",
  "/var/run/dbus",
  "/tmp/.X11-unix",
];

const HOME_FIXED = [
  ".docker/desktop",
  ".docker/run",
  ".colima",
  ".lima",
  ".rd",
  ".1password/agent.sock",
];

const present = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** The pathname sockets in a `/proc/net/unix` text (abstract and unnamed ones left out). */
export function boundSocketPaths(procNetUnix: string): string[] {
  const out = new Set<string>();
  // seven fixed columns, then the path: the rest of the line (it may hold spaces)
  for (const line of procNetUnix.split("\n").slice(1)) {
    const m = /^\s*(?:\S+\s+){7}(.+)$/.exec(line);
    const path = m?.[1];
    if (path?.startsWith("/")) out.add(path);
  }
  return [...out];
}

export interface HostSocketMaskInput {
  env: NodeJS.ProcessEnv;
  home: string;
  /** The service's own places (its state directory, its temporary directory): never masked. */
  own: readonly string[];
  /** `/proc/net/unix` (default: this process's, the host's network namespace). */
  procNetUnix?: string;
  uid?: number;
}

/** The paths to mask for a device service (those that exist). */
export function linuxHostSocketMasks(input: HostSocketMaskInput): string[] {
  const { env, home, own } = input;
  const uid = input.uid ?? process.getuid?.() ?? -1;
  const within = (p: string, d: string) => p === d || p.startsWith(`${d}/`);
  const touchesOwn = (p: string) => own.some((o) => within(o, p) || within(p, o));
  const broad = new Set(["/", "/tmp", "/run", "/var/run", "/var", home]);
  const dirOf = (value: string | undefined, takeDir: boolean) => {
    if (!value || !isAbsolute(value)) return undefined;
    const dir = normalize(takeDir ? dirname(value) : value);
    return broad.has(dir) ? normalize(value) : dir;
  };
  let proc = input.procNetUnix;
  if (proc === undefined)
    try {
      proc = readFileSync("/proc/net/unix", "utf8");
    } catch {
      proc = "";
    }
  // enumerated sockets: a directory with three or more of them is masked whole
  const byDir = new Map<string, string[]>();
  for (const path of boundSocketPaths(proc)) {
    if (touchesOwn(path)) continue;
    const dir = dirname(path);
    byDir.set(dir, [...(byDir.get(dir) ?? []), path]);
  }
  const enumerated: string[] = [];
  for (const [dir, paths] of byDir)
    if (paths.length >= 3 && !broad.has(dir) && !touchesOwn(dir)) enumerated.push(dir);
    else enumerated.push(...paths);
  const candidates = [
    ...FIXED,
    ...HOME_FIXED.map((rel) => join(home, rel)),
    ...(uid >= 0 ? [`/run/user/${uid}`] : []),
    dirOf(env.XDG_RUNTIME_DIR, false),
    dirOf(env.SSH_AUTH_SOCK, true),
    ...enumerated,
  ].filter((p): p is string => typeof p === "string" && !touchesOwn(p) && present(p));
  // a path inside a masked directory needs no mask of its own
  const unique = [...new Set(candidates)].sort((a, b) => a.length - b.length);
  return unique.filter((p, i) => !unique.slice(0, i).some((d) => p.startsWith(`${d}/`)));
}

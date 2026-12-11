/**
 * The host sockets a device service never reaches on Linux (controller's decision on Task 5). A
 * service listens on its own unix socket in its state directory, so the runtime's seccomp filter,
 * which refuses every AF_UNIX socket, is off for it. A socket on a read-only mount can still be
 * connected to, so the host's sockets that hand out authority are masked (`denyRead`: a directory
 * becomes an empty one, a file /dev/null):
 *
 * - the container engines: `/var/run/docker.sock`, `/run/docker.sock`, `/run/containerd`,
 *   `/run/podman`, snapd's sockets;
 * - the system bus (`/run/dbus`, `/var/run/dbus`) and X11 (`/tmp/.X11-unix`);
 * - the user's runtime directory (`/run/user/<uid>` and `$XDG_RUNTIME_DIR`: the session bus,
 *   the gpg and ssh agents, podman, pipewire, …) and the ssh agent's directory (`$SSH_AUTH_SOCK`).
 *
 * capybara-device's own control sockets live in its state directory, which the fixed rules already
 * deny. An agent's command keeps unix sockets closed (seccomp). Abstract sockets are per network
 * namespace, and the connection's namespace is not the host's. Residual: a socket elsewhere (a
 * program's socket in `/tmp`) is reachable by a service.
 */

import { lstatSync } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";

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

const present = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

/** The paths to mask for a device service (those that exist), from `env`. */
export function linuxHostSocketMasks(
  env: NodeJS.ProcessEnv,
  uid = process.getuid?.() ?? -1,
): string[] {
  const dirOf = (value: string | undefined, takeDir: boolean) => {
    if (!value || !isAbsolute(value)) return undefined;
    const dir = normalize(takeDir ? dirname(value) : value);
    // never a whole system directory: a socket directly under / or /tmp masks only itself
    return dir === "/" || dir === "/tmp" || dir === "/run" ? normalize(value) : dir;
  };
  const candidates = [
    ...FIXED,
    ...(uid >= 0 ? [`/run/user/${uid}`] : []),
    dirOf(env.XDG_RUNTIME_DIR, false),
    dirOf(env.SSH_AUTH_SOCK, true),
  ].filter((p): p is string => typeof p === "string");
  return [...new Set(candidates)].filter(present);
}

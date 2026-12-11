import { readFileSync } from "node:fs";

const SWITCH = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";

/** A `/proc/sys/...` value, trimmed, or undefined when absent. */
function readSysctl(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

/**
 * Ubuntu 24.04 and later: AppArmor's restriction of unprivileged user namespaces, which every
 * sandboxed command needs (the connection's network namespace, the overlay mount, bubblewrap).
 * `login` refuses on it with this fix (maintainer ruling, 2026-12-12); `start` reports it. Light,
 * so `login` checks it without loading the sandbox runtime.
 */
export function linuxAppArmorRestriction(
  sysctl: (path: string) => string | undefined = readSysctl,
): string | undefined {
  if (sysctl(SWITCH) !== "1") return undefined;
  return (
    "AppArmor restricts unprivileged user namespaces (Ubuntu 24.04 and later), which every " +
    "sandboxed command needs; allow them with " +
    "`sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0`, and keep it with " +
    "`echo kernel.apparmor_restrict_unprivileged_userns=0 | sudo tee /etc/sysctl.d/60-capybara-device.conf`"
  );
}

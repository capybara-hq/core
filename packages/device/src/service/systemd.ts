import { join } from "node:path";
import { serviceDeviceId } from "./device-id.js";
import type { ServiceSpec } from "./launchd.js";
import { launcherEnv } from "./launcher.js";

export const SYSTEMD_TEMPLATE = "capybara-device@.service";

/** The unit instance of one connection. */
export function systemdUnit(deviceId: string): string {
  return `capybara-device@${serviceDeviceId(deviceId)}.service`;
}

function userUnitDir(home: string): string {
  return join(home, ".config", "systemd", "user");
}

/** The template file every connection's instance runs. */
export function unitPath(home: string): string {
  return join(userUnitDir(home), SYSTEMD_TEMPLATE);
}

/** Directory of the links `systemctl --user enable` makes for units wanted by the default target. */
export function unitWantsDir(home: string): string {
  return join(userUnitDir(home), "default.target.wants");
}

/** The link that enables one connection's instance. */
export function unitWantsLink(home: string, deviceId: string): string {
  return join(unitWantsDir(home), systemdUnit(deviceId));
}

/** A systemd word: quoted, with `\`, `"` and the specifier `%` escaped. */
function word(s: string): string {
  if (/[\r\n]/.test(s)) throw new Error("A service path must fit on one line");
  return `"${s.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
}

/**
 * The systemd user unit template: `/bin/sh <launcher> start --connection %i` (one instance per
 * connection), restarted on failure, wanted by the default target.
 */
export function unitContent(spec: ServiceSpec): string {
  const env = Object.entries(launcherEnv(spec))
    .map(([k, v]) => `Environment=${word(`${k}=${v}`)}`)
    .join("\n");
  return `[Unit]
Description=capybara-device: connects this machine to a Capybara deployment
After=network-online.target

[Service]
ExecStart="/bin/sh" ${word(spec.launcherPath).replaceAll("$", () => "$$")} start --connection %i
Restart=on-failure
RestartSec=5
${env}

[Install]
WantedBy=default.target
`;
}

/** The recorded fallback, or the direct command in a pre-launcher unit. */
function recordedPath(content: string, key: "BIN" | "NODE", index: number) {
  const args = unitExecWords(content);
  if (args?.[0] !== "/bin/sh") return args?.[index];
  const prefix = `Environment="CAPYBARA_FALLBACK_${key}=`;
  const line = content.split("\n").find((s) => s.startsWith(prefix));
  return line?.slice(prefix.length, -1).replace(/\\(.)/g, "$1").replaceAll("%%", "%");
}

export function unitBinPath(content: string): string | undefined {
  return recordedPath(content, "BIN", 1);
}

export function unitNodePath(content: string): string | undefined {
  return recordedPath(content, "NODE", 0);
}

function unitExecWords(content: string): string[] | undefined {
  const line = /^ExecStart=(.*)$/m.exec(content)?.[1];
  if (line === undefined) return undefined;
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
    (m[1] ?? "").replace(/\\(.)/g, "$1").replaceAll("%%", "%"),
  );
}

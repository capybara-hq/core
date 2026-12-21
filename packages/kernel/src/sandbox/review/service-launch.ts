import { DEVICE_SERVICE_ID_RE } from "@capybara-hq/plugin-sdk";
import { servicePathIssue } from "../service-spec.js";
import type { ReviewFacts, SimpleCommand } from "./types.js";

/** A POSIX shell word for the review's command text (bare when it needs no quoting). */
const shellWord = (s: string): string =>
  /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

export function launchCommand(argv: readonly string[]): string {
  return argv.map(shellWord).join(" ");
}

// Defense in depth. The security boundary is the exact code tree and the
// device's link checks. Keep this in sync with packages/device/src/state.ts.
const deviceStateFiles = new Set([
  "generation.json",
  "credential.json",
  "state.lock",
  "keys.json",
  "replay.json",
  "revoked.json",
  "signed.json",
  "prompts.json",
  "consent.json",
  "policy.json",
  "policy.json.lock",
  "host-services.json",
  "owner-report.json",
  "projects.json",
  "docker-credential.json",
]);

/** Return the sole operand that may name private device code. A failed binding
 * still needs review even if the provider substituted an ordinary public path. */
export function localEntryIndex(
  text: string,
  commands: readonly SimpleCommand[],
  facts: ReviewFacts,
): number | undefined {
  const launch = facts.serviceLaunch;
  const home = facts.deviceHome;
  const command = commands[0];
  if (
    !launch ||
    !home?.startsWith("/") ||
    !command ||
    commands.length !== 1 ||
    command.redirects.length !== 0
  )
    return;
  const { deviceId, name, entry, argv, codeDir } = launch;
  if (
    servicePathIssue(home.slice(1)) ||
    !/^[a-zA-Z0-9-]+$/.test(deviceId) ||
    !DEVICE_SERVICE_ID_RE.test(name) ||
    servicePathIssue(entry)
  )
    return;
  const root = `${home}/.capybara/devices/${deviceId}`;
  const state = `${root}/svc/${name}`;
  if (
    facts.workspace !== state ||
    (facts.cwd ?? state) !== state ||
    codeDir !== `${root}/svc-files/${name}` ||
    facts.serviceEntry !== `${codeDir}/${entry}`
  )
    return;
  const basename = entry.slice(entry.lastIndexOf("/") + 1).toLowerCase();
  if (
    deviceStateFiles.has(basename) ||
    /credentials?\.json$/.test(basename) ||
    basename.startsWith(".env")
  )
    return;
  if (
    text !== launchCommand(argv) ||
    command.argv.length !== argv.length ||
    !argv.every((v, i) => command.argv[i] === v)
  )
    return;
  let node = 0;
  if (argv[0] === "env") {
    node = 1;
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[node] ?? "")) node++;
    if (node === 1) return;
  }
  if (argv[node] !== "node" || argv[node + 1] !== facts.serviceEntry) return;
  return node + 1;
}
